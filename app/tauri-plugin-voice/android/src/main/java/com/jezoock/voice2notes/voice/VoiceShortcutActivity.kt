package com.jezoock.voice2notes.voice

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Bundle
import androidx.core.content.ContextCompat

/**
 * Activité transparente déclenchée par :
 * - le rôle Assistant numérique par défaut (`ACTION_ASSIST` — appui long Power) ;
 * - l'Intent `com.jezoock.voice2notes.ACTION_TOGGLE_RECORDING` (mappable au
 *   double-appui bouton Power sur Samsung Touche latérale / RegiStar, Pixel Quick Tap,
 *   raccourcis d'icône et Widget 1x1).
 */
class VoiceShortcutActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val hasMic = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED

        if (!hasMic) {
            // Ouvre l'application principale pour demander la permission micro.
            packageManager.getLaunchIntentForPackage(packageName)?.let { startActivity(it) }
            finish()
            return
        }

        if (VoiceEventBus.isListening) {
            VoiceForegroundService.stop(this)
            // Ramène l'application au premier plan pour valider la proposition de classement.
            packageManager.getLaunchIntentForPackage(packageName)?.let { startActivity(it) }
        } else {
            VoiceForegroundService.start(this)
        }
        finish()
    }
}
