# voice2Notes

Application mobile (**Android**) et **Desktop** (Linux / Windows / macOS) **Local-First**, légère et centrée sur la voix pour la prise, le nettoyage, l'organisation automatique et l'interrogation de notes Markdown stockées dans un dépôt Git.

## Fonctionnalités livrées (Phases 0 → 3)

- **Phase 1 — MVP Android (Dictaphone + IA + Git Markdown + Explorateur + Sync)** :
  - **Mode Dictaphone écran éteint** ([`app/tauri-plugin-voice`](app/tauri-plugin-voice)) : `ForegroundService` micro, `SpeechRecognizer` continu, capture AAC-M4A compacte (`24 kbps`) avec handoff Whisper (`/v1/audio/transcriptions`), vibrations haptiques codées et déclencheurs rapides (`ACTION_ASSIST` Power long, Intent mappable double-Power, Quick Settings Tile, Widget 1×1, Accessibilité Volume opt-in).
  - **Commandes vocales temps réel** ([`core/note-organizer`](core/note-organizer)) : *« Application organise dans thème A »*, *« Application nouvelle section … »*, *« Application annule »*, *« Application termine »*.
  - **Analyse, nettoyage & proposition avec diff** : Agent Tool Calling sur `GitVault` via [FreeLLMAPI](https://github.com/tashfeenahmed/freellmapi) avec **bascule automatique (failover)** de l'instance locale téléphone vers l'instance serveur de backup dès l'épuisement des modèles compétents (`execution_status=ready` / `429` / `503`), et file hors-ligne `_inbox/`.
  - **Explorateur & Éditeur Markdown** (`dot-stash` v0.2.0) : gestion manuelle des dossiers/notes, recherche plein texte accent-insensible, historique Git, diff unifié et restauration de versions.
  - **Synchronisation multi-backends** ([`core/sync-engine`](core/sync-engine)) : **Local + Git Remote** par défaut (3-way merge + copies `.conflict-*` sans perte) et backups optionnels **FTP** et **Google Drive** (working tree Markdown hors `.git/`).
- **Phase 2 — Assistant Vocal & Moteur d'Automatisation Embarqué** ([`core/workflow-engine`](core/workflow-engine)) :
  - Moteur de workflows DAG JSON ultra-léger 100 % embarqué en Rust (remplaçant `n8n`), versionné dans `.voice2notes/workflows/` avec modèles prêts à l'emploi, tâches `- [ ]`, prompts LLM, TTS natif Android / Web Speech et relais Webhook HTTP.
  - Assistant conversationnel interrogeant le dépôt Git + recherche sémantique incrémentale (`/v1/embeddings` + cosinus).
- **Phase 3 — Application Desktop & Multi-appareils** :
  - Layout adaptatif Desktop (`>= 960px`) avec barre latérale permanente, éditeur **Split-View** temps réel, raccourcis `Ctrl/Cmd+S`, `Ctrl/Cmd+K` et raccourci clavier global système **`Ctrl+Shift+Space`** (`tauri-plugin-global-shortcut` Desktop uniquement).
  - Résolveur visuel de conflits Git avec fusion assistée par `FreeLLMAPI`.
  - Workflow CI/CD multi-plateformes (`.github/workflows/release-builds.yml`) pour APK Android `arm64-v8a`, Linux, Windows et macOS.

## Démarrage rapide

```bash
# 1. Tests du cœur Rust (unitaires + intégration Git, Failover FreeLLMAPI, Agent IA, Sync, Workflows)
cargo test --workspace

# 2. Frontend dot-stash + Vite
gh release download v0.2.0 --repo jezoock/dot-stash --pattern 'dot-stash-*.tgz' --dir app/vendor
cd app && npm install && npm run dev

# 3. Serveur FreeLLMAPI de backup (optionnel)
# Voir infra/freellmapi/README.md
```

## Documentation

- [Architecture technique](docs/architecture.md)
- [Grammaire des commandes vocales](docs/voice-commands.md)
- [Déploiement FreeLLMAPI (Téléphone + Backup serveur)](infra/freellmapi/README.md)
