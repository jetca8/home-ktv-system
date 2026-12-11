package com.liuyue.homektv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LaunchConfigTest {
    @Test
    fun usesDefaultsWhenLaunchValuesAreBlank() {
        val config = LaunchConfig.from(
            rawApiBaseUrl = null,
            rawRoom = "",
            rawMediaUrl = "   ",
        )

        assertEquals("http://192.168.1.152:4000", config.apiBaseUrl)
        assertEquals("living-room", config.roomSlug)
        assertNull(config.mediaUrl)
    }

    @Test
    fun usesSavedPreferencesWhenIntentValuesAreBlank() {
        val config = LaunchConfig.from(
            rawApiBaseUrl = null,
            rawRoom = null,
            rawMediaUrl = null,
            savedApiBaseUrl = "192.168.1.200:4000/",
            savedDeviceName = "影音室电视",
        )

        assertEquals("http://192.168.1.200:4000", config.apiBaseUrl)
        assertEquals("影音室电视", config.deviceName)
    }

    @Test
    fun trimsExplicitLaunchValuesAndIgnoresRoomOverride() {
        val config = LaunchConfig.from(
            rawApiBaseUrl = " http://192.168.5.64:4000/ ",
            rawRoom = " game-room ",
            rawMediaUrl = " http://192.168.5.64:4000/media/raw/sample.mkv ",
            rawDeviceId = " android-tv-existing ",
            rawDeviceName = " 客厅电视 ",
        )

        assertEquals("http://192.168.5.64:4000", config.apiBaseUrl)
        assertEquals("living-room", config.roomSlug)
        assertEquals("http://192.168.5.64:4000/media/raw/sample.mkv", config.mediaUrl)
        assertEquals("android-tv-existing", config.deviceId)
        assertEquals("客厅电视", config.deviceName)
    }
}
