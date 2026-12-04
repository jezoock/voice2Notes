package com.jezoock.voice2notes.voice

import android.content.Context
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import java.util.concurrent.CopyOnWriteArrayList

interface VoiceEventListener {
    fun onUtterance(text: String, isFinal: Boolean)
    fun onRecordingStateChanged(listening: Boolean, audioFilePath: String?)
    fun onAudioLevel(level: Float)
}

/**
 * Bus mémoire léger reliant [VoiceForegroundService], les raccourcis système et
 * [VoiceRecorderPlugin]. Conserve un tampon borné si l'utilisateur dicte écran
 * éteint avant le réveil de la WebView.
 */
object VoiceEventBus {
    private val listeners = CopyOnWriteArrayList<VoiceEventListener>()
    private val pendingUtterances = ArrayDeque<String>(64)

    @Volatile
    var isListening: Boolean = false

    @Volatile
    var lastAudioPath: String? = null

    @Volatile
    var startedAtMs: Long = 0L

    fun register(listener: VoiceEventListener) {
        listeners.addIfAbsent(listener)
        synchronized(pendingUtterances) {
            while (pendingUtterances.isNotEmpty()) {
                listener.onUtterance(pendingUtterances.removeFirst(), true)
            }
        }
    }

    fun unregister(listener: VoiceEventListener) {
        listeners.remove(listener)
    }

    fun emitUtterance(text: String, isFinal: Boolean) {
        val clean = text.trim()
        if (clean.isEmpty()) return
        if (listeners.isEmpty() && isFinal) {
            synchronized(pendingUtterances) {
                if (pendingUtterances.size >= 64) {
                    pendingUtterances.removeFirst()
                }
                pendingUtterances.addLast(clean)
            }
            return
        }
        for (listener in listeners) {
            listener.onUtterance(clean, isFinal)
        }
    }

    fun emitAudioLevel(level: Float) {
        val clamped = level.coerceIn(0f, 1f)
        for (listener in listeners) {
            listener.onAudioLevel(clamped)
        }
    }

    fun emitStateChanged(listening: Boolean, audioFilePath: String?) {
        isListening = listening
        if (audioFilePath != null) {
            lastAudioPath = audioFilePath
        }
        for (listener in listeners) {
            listener.onRecordingStateChanged(listening, lastAudioPath)
        }
    }

    /** Joue un retour haptique distinctif permettant de piloter le dictaphone sans écran. */
    fun playHaptic(context: Context, cue: String) {
        val vibrator: Vibrator? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val manager = context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
            manager?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
        if (vibrator == null || !vibrator.hasVibrator()) return

        val timings: LongArray = when (cue) {
            "double_short" -> longArrayOf(0, 55, 65, 55)
            "double_micro" -> longArrayOf(0, 30, 45, 30)
            "medium_single" -> longArrayOf(0, 120)
            else -> longArrayOf(0, 50) // short_single
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            vibrator.vibrate(VibrationEffect.createWaveform(timings, -1))
        } else {
            @Suppress("DEPRECATION")
            vibrator.vibrate(timings, -1)
        }
    }
}
