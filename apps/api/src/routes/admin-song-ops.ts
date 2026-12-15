import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ApiConfig } from "../config.js";
import { isAdminRequestAuthorized } from "../modules/admin/admin-auth.js";
import { AdminSongOpsError, type AdminSongOpsService } from "../modules/admin/admin-song-ops-service.js";
import type { NewSongsIngestService } from "../modules/ingest/new-songs-ingest-service.js";

export interface AdminSongOpsRouteDependencies {
  config?: ApiConfig | undefined;
  adminSongOps: AdminSongOpsService;
  newSongsIngest?: NewSongsIngestService | undefined;
}

interface VerifyPinBody {
  pin?: string;
}

interface JobsQuery {
  limit?: string | number;
}

export async function registerAdminSongOpsRoutes(
  server: FastifyInstance,
  dependencies: AdminSongOpsRouteDependencies
): Promise<void> {
  server.post<{ Body: VerifyPinBody }>("/admin/auth/verify", async (request, reply) => {
    const provided = readPinFromRequest(request);
    const result = dependencies.adminSongOps.verifyPin(provided);
    if (!result.ok) {
      await reply.code(401).send({ code: "ADMIN_PIN_INVALID", pinRequired: result.pinRequired });
      return;
    }
    await reply.send({ ok: true, pinRequired: result.pinRequired });
  });

  server.get<{ Querystring: { q?: string; limit?: string | number } }>("/admin/songs/ops-search", async (request, reply) => {
    if (!(await ensureAdminPin(request, reply, dependencies))) {
      return;
    }
    try {
      const q = String(request.query.q ?? "");
      const parsed = typeof request.query.limit === "number"
        ? request.query.limit
        : Number.parseInt(String(request.query.limit ?? ""), 10);
      const limit = Number.isFinite(parsed) ? parsed : 30;
      const result = await dependencies.adminSongOps.searchSongsForOps(q, limit);
      await reply.send(result);
    } catch (err) {
      await handleAdminOpsError(reply, err);
    }
  });

  server.get("/admin/ingest/new-songs/status", async (request, reply) => {
    if (!(await ensureAdminPin(request, reply, dependencies))) {
      return;
    }
    if (!dependencies.newSongsIngest) {
      await reply.code(503).send({ code: "INGEST_UNAVAILABLE", message: "New songs ingest service unavailable" });
      return;
    }
    await reply.send(await dependencies.newSongsIngest.getStatus());
  });

  server.get("/admin/ingest/new-songs/preview", async (request, reply) => {
    if (!(await ensureAdminPin(request, reply, dependencies))) {
      return;
    }
    if (!dependencies.newSongsIngest) {
      await reply.code(503).send({ code: "INGEST_UNAVAILABLE", message: "New songs ingest service unavailable" });
      return;
    }
    await reply.send(await dependencies.newSongsIngest.previewPendingFiles());
  });

  server.post<{ Body: { dryRun?: boolean } }>("/admin/ingest/new-songs/start", async (request, reply) => {
    if (!(await ensureAdminPin(request, reply, dependencies))) {
      return;
    }
    if (!dependencies.newSongsIngest) {
      await reply.code(503).send({ code: "INGEST_UNAVAILABLE", message: "New songs ingest service unavailable" });
      return;
    }
    try {
      const dryRun = Boolean(request.body?.dryRun);
      const result = await dependencies.newSongsIngest.startIngest({ dryRun });
      await reply.code(result.started ? 202 : 200).send(result);
    } catch (err) {
      await handleAdminOpsError(reply, err);
    }
  });

  server.delete<{ Params: { songId: string } }>("/admin/songs/:songId", async (request, reply) => {
    if (!(await ensureAdminPin(request, reply, dependencies))) {
      return;
    }
    try {
      const result = await dependencies.adminSongOps.softDeleteSong(request.params.songId);
      await reply.send(result);
    } catch (err) {
      await handleAdminOpsError(reply, err);
    }
  });

  server.post<{ Params: { songId: string } }>("/admin/songs/:songId/swap-track-db", async (request, reply) => {
    if (!(await ensureAdminPin(request, reply, dependencies))) {
      return;
    }
    try {
      const result = await dependencies.adminSongOps.swapTrackInDatabase(request.params.songId);
      await reply.send(result);
    } catch (err) {
      await handleAdminOpsError(reply, err);
    }
  });

  server.post<{ Params: { songId: string } }>("/admin/songs/:songId/swap-track-ffmpeg", async (request, reply) => {
    if (!(await ensureAdminPin(request, reply, dependencies))) {
      return;
    }
    try {
      const job = await dependencies.adminSongOps.enqueueFfmpegTrackSwap(request.params.songId);
      await reply.code(202).send({ ok: true, job });
    } catch (err) {
      await handleAdminOpsError(reply, err);
    }
  });

  server.get<{ Querystring: JobsQuery }>("/admin/jobs/swap-track", async (request, reply) => {
    if (!(await ensureAdminPin(request, reply, dependencies))) {
      return;
    }
    const rawLimit = request.query.limit;
    const parsed = typeof rawLimit === "number" ? rawLimit : Number.parseInt(String(rawLimit ?? ""), 10);
    const limit = Number.isFinite(parsed) ? parsed : 30;
    const jobs = await dependencies.adminSongOps.listTrackSwapJobs(limit);
    await reply.send({ jobs });
  });
}

function readPinFromRequest(request: FastifyRequest): string | undefined {
  const headerPin = request.headers["x-admin-pin"];
  if (typeof headerPin === "string" && headerPin.trim()) {
    return headerPin.trim();
  }
  const body = request.body as Record<string, unknown> | undefined;
  if (body && typeof body.pin === "string" && body.pin.trim()) {
    return body.pin.trim();
  }
  return undefined;
}

async function ensureAdminPin(
  request: FastifyRequest,
  reply: FastifyReply,
  dependencies: AdminSongOpsRouteDependencies
): Promise<boolean> {
  if (dependencies.config && isAdminRequestAuthorized(dependencies.config, request)) {
    return true;
  }
  const check = dependencies.adminSongOps.verifyPin(readPinFromRequest(request));
  if (!check.ok) {
    await reply.code(401).send({
      code: "ADMIN_PIN_INVALID",
      message: "Invalid or missing X-Admin-Pin header"
    });
    return false;
  }
  return true;
}

async function handleAdminOpsError(reply: FastifyReply, err: unknown): Promise<void> {
  if (err instanceof AdminSongOpsError) {
    await reply.code(err.statusCode).send({ code: err.code, message: err.message });
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  await reply.code(500).send({ code: "ADMIN_OP_FAILED", message });
}
