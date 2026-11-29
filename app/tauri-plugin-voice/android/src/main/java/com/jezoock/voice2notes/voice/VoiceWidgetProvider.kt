package com.jezoock.voice2notes.voice

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews

/** Widget 1x1 écran d'accueil / verrouillage lançant le mode dictaphone. */
class VoiceWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray
    ) {
        val intent = Intent(context, VoiceShortcutActivity::class.java).apply {
            action = "com.jezoock.voice2notes.ACTION_TOGGLE_RECORDING"
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        val pending = PendingIntent.getActivity(
            context,
            42,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        for (widgetId in appWidgetIds) {
            val views = RemoteViews(context.packageName, R.layout.widget_voice_dictaphone)
            views.setOnClickPendingIntent(R.id.v2n_widget_root, pending)
            appWidgetManager.updateAppWidget(widgetId, views)
        }
    }
}
