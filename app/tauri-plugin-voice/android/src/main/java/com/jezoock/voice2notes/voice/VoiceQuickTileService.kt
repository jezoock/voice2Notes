package com.jezoock.voice2notes.voice

import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

/** Tuile Paramètres Rapides permettant de lancer/arrêter le dictaphone en 1 tap. */
class VoiceQuickTileService : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        refreshTile()
    }

    override fun onClick() {
        super.onClick()
        if (VoiceEventBus.isListening) {
            VoiceForegroundService.stop(this)
        } else {
            VoiceForegroundService.start(this)
        }
        refreshTile()
    }

    private fun refreshTile() {
        val tile = qsTile ?: return
        tile.state = if (VoiceEventBus.isListening) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        tile.updateTile()
    }
}
