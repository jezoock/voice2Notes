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
 * Service Android de premier plan (`microphone`) assurant l'enregistrement audio
 * continu et silencieux (AAC-M4A ~240 Ko/min, zéro bip système) même écran éteint.
 *
 * Un mode optionnel `enableLiveStt` permet d'utiliser `SpeechRecognizer` (sans
 * ouvrir simultanément `MediaRecorder` pour éviter les conflits micro et les bips
 * en boucle toutes les 3 secondes).
 */
class VoiceForegroundService : Service() {

    companion object {
        const val ACTION_START = "com.jezoock.voice2notes.ACTION_START_VOICE"
        const val ACTION_STOP = "com.jezoock.voice2notes.ACTION_STOP_VOICE"
        const val EXTRA_LANGUAGE = "language"
        const val EXTRA_RECORD_AUDIO = "record_audio"
        const val EXTRA_ENABLE_LIVE_STT = "enable_live_stt"

        private const val CHANNEL_ID = "voice2notes_dictaphone"
        private const val NOTIFICATION_ID = 4201
        private const val MAX_WAKELOCK_MS = 15 * 60 * 1000L
        private const val MAX_CONSECUTIVE_STT_ERRORS = 3

        @Volatile
        private var activeInstance: VoiceForegroundService? = null

        fun start(
            context: Context,
            language: String = "fr-FR",
            recordAudio: Boolean = true,
            enableLiveStt: Boolean = false
        ) {
            val intent = Intent(context, VoiceForegroundService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_LANGUAGE, language)
                putExtra(EXTRA_RECORD_AUDIO, recordAudio)
                putExtra(EXTRA_ENABLE_LIVE_STT, enableLiveStt)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        /** Arrête immédiatement le service et finalise l'enregistrement audio de façon synchrone. */
        fun stopAndFinalize(context: Context): String? {
            VoiceEventBus.isListening = false
            val instance = activeInstance
            val finalized = instance?.stopDictaphoneSync() ?: VoiceEventBus.lastAudioPath
            try {
                context.stopService(Intent(context, VoiceForegroundService::class.java))
            } catch (_: Throwable) {
            }
            val validFile = finalized?.let { path ->
                val f = File(path)
                if (f.exists() && f.length() > 0L) f.absolutePath else null
            }
            VoiceEventBus.lastAudioPath = validFile
            return validFile
        }

        fun stop(context: Context) {
            stopAndFinalize(context)
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val stateLock = Any()
    private var speechRecognizer: SpeechRecognizer? = null
    private var mediaRecorder: MediaRecorder? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var currentLanguage: String = "fr-FR"
    private var currentAudioFile: File? = null
    private var consecutiveSttErrors = 0

    @Volatile
    private var active = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopDictaphoneSync()
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_START, null -> {
                val lang = intent?.getStringExtra(EXTRA_LANGUAGE) ?: "fr-FR"
                val recordAudio = intent?.getBooleanExtra(EXTRA_RECORD_AUDIO, true) ?: true
                val enableLiveStt = intent?.getBooleanExtra(EXTRA_ENABLE_LIVE_STT, false) ?: false
                startDictaphone(lang, recordAudio, enableLiveStt)
            }
        }
        return START_NOT_STICKY
    }

    private fun startDictaphone(language: String, recordAudio: Boolean, enableLiveStt: Boolean) {
        synchronized(stateLock) {
            if (active) return
            active = true
            activeInstance = this
            consecutiveSttErrors = 0
            currentLanguage = normalizeLocale(language)
            currentAudioFile = null
            VoiceEventBus.lastAudioPath = null
            VoiceEventBus.startedAtMs = System.currentTimeMillis()
        }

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

        // Règle stricte anti-conflit matériel micro : jamais MediaRecorder et SpeechRecognizer en même temps.
        if (enableLiveStt && SpeechRecognizer.isRecognitionAvailable(this)) {
            mainHandler.post { startSpeechLoop() }
        } else if (recordAudio) {
            startCompactAudioRecording()
        }

        VoiceEventBus.playHaptic(this, "short_single")
        VoiceEventBus.emitStateChanged(true, currentAudioFile?.absolutePath)
    }

    /** Arrêt idempotent, synchrone et garanti sans fuite de ressources micro. */
    fun stopDictaphoneSync(): String? {
        val wasActive: Boolean
        synchronized(stateLock) {
            wasActive = active
            active = false
            if (activeInstance === this) {
                activeInstance = null
            }
        }
        mainHandler.removeCallbacksAndMessages(null)
        if (Looper.myLooper() == Looper.getMainLooper()) {
            destroySpeechRecognizer()
        } else {
            mainHandler.post { destroySpeechRecognizer() }
        }

        val finalizedPath = stopCompactAudioRecording()
        releaseWakeLock()
        try {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } catch (_: Throwable) {
        }
        stopSelf()

        if (wasActive) {
            VoiceEventBus.playHaptic(this, "double_short")
            VoiceEventBus.emitStateChanged(false, finalizedPath)
        }
        return finalizedPath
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
                consecutiveSttErrors = 0
                val best = results
                    ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    ?.firstOrNull()
                if (!best.isNullOrBlank()) {
                    VoiceEventBus.emitUtterance(best, true)
                }
                scheduleRestart(400L)
            }

            override fun onError(error: Int) {
                if (!active) return
                // Erreurs fatales : ne jamais relancer en boucle (évite le bip toutes les 3s).
                val fatal = error == SpeechRecognizer.ERROR_AUDIO ||
                    error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS ||
                    error == SpeechRecognizer.ERROR_CLIENT ||
                    error == SpeechRecognizer.ERROR_NETWORK ||
                    error == SpeechRecognizer.ERROR_NETWORK_TIMEOUT
                consecutiveSttErrors += 1
                if (fatal || consecutiveSttErrors >= MAX_CONSECUTIVE_STT_ERRORS) {
                    destroySpeechRecognizer()
                    // Bascule silencieusement vers MediaRecorder pour ne pas perdre la dictée.
                    if (active && mediaRecorder == null) {
                        startCompactAudioRecording()
                    }
                    return
                }
                val delayMs = 1_500L * consecutiveSttErrors
                scheduleRestart(delayMs)
            }
        })

        val recognizerIntent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, currentLanguage)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 10_000L)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 10_000L)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 8_000L)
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

    /** Enregistrement audio AAC-M4A silencieux et continu (~240 Ko/min), prêt pour Whisper/stockage. */
    private fun startCompactAudioRecording() {
        synchronized(stateLock) {
            if (mediaRecorder != null) return
            val outFile = File(cacheDir, "voice2notes_capture_${System.currentTimeMillis()}.m4a")
            try {
                val recorder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    MediaRecorder(this)
                } else {
                    @Suppress("DEPRECATION")
                    MediaRecorder()
                }
                recorder.apply {
                    setAudioSource(MediaRecorder.AudioSource.MIC)
                    setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
                    setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                    setAudioSamplingRate(16_000)
                    setAudioEncodingBitRate(32_000)
                    setAudioChannels(1)
                    setOutputFile(outFile.absolutePath)
                    prepare()
                    start()
                }
                mediaRecorder = recorder
                currentAudioFile = outFile
                VoiceEventBus.lastAudioPath = outFile.absolutePath
            } catch (_: Throwable) {
                currentAudioFile = null
                VoiceEventBus.lastAudioPath = null
                try {
                    mediaRecorder?.release()
                } catch (_: Throwable) {
                }
                mediaRecorder = null
            }
        }
    }

    private fun stopCompactAudioRecording(): String? {
        synchronized(stateLock) {
            val recorder = mediaRecorder
            mediaRecorder = null
            if (recorder != null) {
                try {
                    recorder.stop()
                } catch (_: Throwable) {
                    // Si l'enregistrement a duré < 300ms, MediaRecorder.stop() peut lever RuntimeException.
                    currentAudioFile?.delete()
                    currentAudioFile = null
                }
                try {
                    recorder.reset()
                    recorder.release()
                } catch (_: Throwable) {
                }
            }
            val path = currentAudioFile?.takeIf { it.exists() && it.length() > 0L }?.absolutePath
            VoiceEventBus.lastAudioPath = path
            return path
        }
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
                setSound(null, null)
                enableVibration(false)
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
            .setContentTitle("voice2Notes — Enregistrement en cours")
            .setContentText("Appuie sur Arrêter pour traiter ou sauvegarder la capture")
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setOngoing(true)
            .setSilent(true)
            .addAction(android.R.drawable.ic_media_pause, "Arrêter", stopPending)
            .build()
    }

    private fun normalizeLocale(lang: String): String =
        when (lang.lowercase()) {
            "fr" -> "fr-FR"
            "en" -> "en-US"
            else -> lang
        }

    override fun onDestroy() {
        stopDictaphoneSync()
        super.onDestroy()
    }
}
