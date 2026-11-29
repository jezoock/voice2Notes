package com.jezoock.voice2notes.voice

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.MediaRecorder
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.app.NotificationCompat
import java.io.File

/**
 * Service Android de premier plan (`microphone`) permettant la dictée continue
 * et la détection des mots-clés de contrôle même écran éteint.
 */
class VoiceForegroundService : Service() {

    companion object {
        const val ACTION_START = "com.jezoock.voice2notes.ACTION_START_VOICE"
        const val ACTION_STOP = "com.jezoock.voice2notes.ACTION_STOP_VOICE"
        const val EXTRA_LANGUAGE = "language"
        const val EXTRA_RECORD_AUDIO = "record_audio"

        private const val CHANNEL_ID = "voice2notes_dictaphone"
        private const val NOTIFICATION_ID = 4201
        private const val MAX_WAKELOCK_MS = 15 * 60 * 1000L

        fun start(context: Context, language: String = "fr-FR", recordAudio: Boolean = true) {
            val intent = Intent(context, VoiceForegroundService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_LANGUAGE, language)
                putExtra(EXTRA_RECORD_AUDIO, recordAudio)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context, VoiceForegroundService::class.java).apply {
                action = ACTION_STOP
            }
            context.startService(intent)
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private var speechRecognizer: SpeechRecognizer? = null
    private var mediaRecorder: MediaRecorder? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var currentLanguage: String = "fr-FR"
    private var currentAudioFile: File? = null
    private var active = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopDictaphone()
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_START, null -> {
                val lang = intent?.getStringExtra(EXTRA_LANGUAGE) ?: "fr-FR"
                val recordAudio = intent?.getBooleanExtra(EXTRA_RECORD_AUDIO, true) ?: true
                startDictaphone(lang, recordAudio)
            }
        }
        return START_STICKY
    }

    private fun startDictaphone(language: String, recordAudio: Boolean) {
        if (active) return
        active = true
        currentLanguage = normalizeLocale(language)
        VoiceEventBus.startedAtMs = System.currentTimeMillis()

        ensureNotificationChannel()
        val notification = buildNotification()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }

        acquireWakeLock()
        if (recordAudio) {
            startCompactAudioRecording()
        }
        VoiceEventBus.playHaptic(this, "short_single")
        VoiceEventBus.emitStateChanged(true, currentAudioFile?.absolutePath)

        mainHandler.post { startSpeechLoop() }
    }

    private fun stopDictaphone() {
        if (!active) return
        active = false
        mainHandler.removeCallbacksAndMessages(null)
        mainHandler.post { destroySpeechRecognizer() }
        stopCompactAudioRecording()
        releaseWakeLock()
        VoiceEventBus.playHaptic(this, "double_short")
        VoiceEventBus.emitStateChanged(false, currentAudioFile?.absolutePath)
        stopForeground(STOP_FOREGROUND_REMOVE)
    }

    private fun startSpeechLoop() {
        if (!active || !SpeechRecognizer.isRecognitionAvailable(this)) return
        destroySpeechRecognizer()

        val recognizer = SpeechRecognizer.createSpeechRecognizer(this)
        recognizer.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) = Unit
            override fun onBeginningOfSpeech() = Unit
            override fun onRmsChanged(rmsdB: Float) = Unit
            override fun onBufferReceived(buffer: ByteArray?) = Unit
            override fun onEndOfSpeech() = Unit
            override fun onEvent(eventType: Int, params: Bundle?) = Unit

            override fun onPartialResults(partialResults: Bundle?) {
                val best = partialResults
                    ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    ?.firstOrNull()
                if (!best.isNullOrBlank()) {
                    VoiceEventBus.emitUtterance(best, false)
                }
            }

            override fun onResults(results: Bundle?) {
                val best = results
                    ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    ?.firstOrNull()
                if (!best.isNullOrBlank()) {
                    VoiceEventBus.emitUtterance(best, true)
                }
                scheduleRestart(150L)
            }

            override fun onError(error: Int) {
                val delayMs = when (error) {
                    SpeechRecognizer.ERROR_NO_MATCH,
                    SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> 200L
                    SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> 600L
                    else -> 800L
                }
                scheduleRestart(delayMs)
            }
        })

        val recognizerIntent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, currentLanguage)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        }

        speechRecognizer = recognizer
        recognizer.startListening(recognizerIntent)
    }

    private fun scheduleRestart(delayMs: Long) {
        if (!active) return
        mainHandler.postDelayed({
            if (active) startSpeechLoop()
        }, delayMs)
    }

    private fun destroySpeechRecognizer() {
        speechRecognizer?.let {
            try {
                it.cancel()
                it.destroy()
            } catch (_: Throwable) {
            }
        }
        speechRecognizer = null
    }

    /** Enregistrement audio AAC-M4A très léger (~180 Ko/min) pour Whisper haute fidélité optionnel. */
    private fun startCompactAudioRecording() {
        val outFile = File(cacheDir, "voice2notes_capture_${System.currentTimeMillis()}.m4a")
        currentAudioFile = outFile
        try {
            val recorder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                MediaRecorder(this)
            } else {
                @Suppress("DEPRECATION")
                MediaRecorder()
            }
            recorder.apply {
                setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)
                setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
                setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                setAudioSamplingRate(16_000)
                setAudioEncodingBitRate(24_000)
                setAudioChannels(1)
                setOutputFile(outFile.absolutePath)
                prepare()
                start()
            }
            mediaRecorder = recorder
        } catch (_: Throwable) {
            // Sur certains appareils, l'accès simultané micro + SpeechRecognizer est exclusif :
            // on continue proprement avec SpeechRecognizer uniquement.
            currentAudioFile = null
            stopCompactAudioRecording()
        }
    }

    private fun stopCompactAudioRecording() {
        mediaRecorder?.let {
            try {
                it.stop()
            } catch (_: Throwable) {
            }
            try {
                it.release()
            } catch (_: Throwable) {
            }
        }
        mediaRecorder = null
    }

    private fun acquireWakeLock() {
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
        val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "voice2notes:dictaphone")
        lock.setReferenceCounted(false)
        lock.acquire(MAX_WAKELOCK_MS)
        wakeLock = lock
    }

    private fun releaseWakeLock() {
        wakeLock?.let {
            if (it.isHeld) it.release()
        }
        wakeLock = null
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Mode Dictaphone voice2Notes",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Notification active pendant la prise de note vocale"
            }
            val nm = getSystemService(NotificationManager::class.java)
            nm?.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(): Notification {
        val stopIntent = Intent(this, VoiceForegroundService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPending = PendingIntent.getService(
            this,
            1,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("voice2Notes — Dictaphone actif")
            .setContentText("Écoute des commandes vocales en cours…")
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setOngoing(true)
            .addAction(android.R.drawable.ic_media_pause, "Terminer", stopPending)
            .build()
    }

    private fun normalizeLocale(lang: String): String =
        when (lang.lowercase()) {
            "fr" -> "fr-FR"
            "en" -> "en-US"
            else -> lang
        }

    override fun onDestroy() {
        stopDictaphone()
        super.onDestroy()
    }
}
