# voice2Notes

Application mobile (Android) et desktop (Phase 3) **Local-First**, légère et centrée sur la voix pour la prise, le nettoyage et l'organisation automatique de notes Markdown dans un dépôt Git.

## Stack & Architecture

- **Application** : [Tauri v2](https://v2.tauri.app/) (backend natif Rust + plugin natif Kotlin Android)
- **Frontend** : TypeScript + Vite + [dot-stash](https://github.com/jezoock/dot-stash) (Web Components Light-DOM `ds-*` sans dépendance runtime)
- **Moteur IA** : [FreeLLMAPI](https://github.com/tashfeenahmed/freellmapi) (API OpenAI-compatible `/v1`) avec **instance primaire sur le téléphone** et **bascule automatique (failover)** vers une **instance serveur de backup** lorsque les quotas des modèles compétents locaux sont épuisés
- **Stockage** : Dépôt **Git Markdown** local-first (synchronisation **Git Remote** par défaut ; backups optionnels **FTP/SFTP** et **Google Drive**)
- **Automatisation (Phase 2)** : Moteur de workflows DAG ultra-léger embarqué en Rust (`core/workflow-engine`)

## Structure du dépôt

```text
voice2Notes/
├── Cargo.toml                 # Workspace Rust (cœur métier partagé Mobile + Desktop)
├── core/
│   ├── git-vault/             # Repo Git local, CRUD Markdown, frontmatter YAML, recherche
│   ├── llm-client/            # Client FreeLLMAPI (/v1) + failover Primaire -> Backup
│   ├── note-organizer/        # Parseur commandes vocales + agent classeur (Proposal Diff)
│   ├── sync-engine/           # Sync Git Remote (défaut) + backups FTP/SFTP & Google Drive
│   └── workflow-engine/       # (Phase 2) Moteur d'automatisation DAG JSON embarqué
├── app/                       # Frontend TypeScript + dot-stash & wrapper Tauri v2
│   ├── vendor/                # Archive dot-stash-0.2.0.tgz
│   ├── src/                   # UI Web Components (ds-*)
│   └── src-tauri/             # Backend Tauri v2 & configuration Android / Desktop
├── infra/freellmapi/          # Kit Docker Compose pour le serveur FreeLLMAPI de backup
└── docs/                      # Spécifications architecture & commandes vocales
```

## Démarrage rapide (développement)

### 1. Tests du cœur Rust

```bash
cargo test --workspace
```

### 2. Frontend (`dot-stash` + Vite)

Télécharger l'archive `dot-stash` (une seule fois si non présente dans `app/vendor/`) :

```bash
gh release download v0.2.0 --repo jezoock/dot-stash --pattern 'dot-stash-*.tgz' --dir app/vendor
```

Puis installer et lancer le serveur de développement :

```bash
cd app
npm install
npm run dev
```

### 3. Serveur FreeLLMAPI de backup (optionnel)

Voir [infra/freellmapi/README.md](infra/freellmapi/README.md).

## Documentation

- [Architecture technique](docs/architecture.md)
- [Grammaire des commandes vocales](docs/voice-commands.md)
- [Déploiement FreeLLMAPI (Téléphone + Backup serveur)](infra/freellmapi/README.md)
