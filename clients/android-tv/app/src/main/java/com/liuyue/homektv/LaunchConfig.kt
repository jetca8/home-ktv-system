package com.liuyue.homektv

data class LaunchConfig(
    val apiBaseUrl: String,
    val roomSlug: String,
    val mediaUrl: String?,
    val deviceId: String?,
    val deviceName: String,
) {
    companion object {
        const val DEFAULT_API_BASE_URL = "http://192.168.1.152:4000"
        private const val DEFAULT_ROOM_SLUG = "living-room"
        const val DEFAULT_DEVICE_NAME = "HomeKTV Android TV"

        fun from(
            rawApiBaseUrl: String?,
            rawRoom: String?,
            rawMediaUrl: String?,
            rawDeviceId: String? = null,
            rawDeviceName: String? = null,
            savedApiBaseUrl: String? = null,
            savedDeviceName: String? = null,
        ): LaunchConfig {
            return LaunchConfig(
                apiBaseUrl = normalizeApiBaseUrl(rawApiBaseUrl)
                    ?: normalizeApiBaseUrl(savedApiBaseUrl)
                    ?: DEFAULT_API_BASE_URL,
                roomSlug = DEFAULT_ROOM_SLUG,
                mediaUrl = rawMediaUrl.cleanUrl(),
                deviceId = rawDeviceId.cleanValue(),
                deviceName = rawDeviceName.cleanValue()
                    ?: savedDeviceName.cleanValue()
                    ?: DEFAULT_DEVICE_NAME,
            )
        }

        fun normalizeApiBaseUrl(raw: String?): String? {
            val cleaned = raw.cleanValue() ?: return null
            val withScheme = if (
                cleaned.startsWith("http://", ignoreCase = true) ||
                cleaned.startsWith("https://", ignoreCase = true)
            ) {
                cleaned
            } else {
                "http://$cleaned"
            }
            return withScheme.trimEnd('/')
        }

        private fun String?.cleanValue(): String? {
            val value = this?.trim()
            return value?.takeIf { it.isNotEmpty() }
        }

        private fun String?.cleanUrl(): String? {
            return cleanValue()?.trimEnd('/')
        }
    }
}
