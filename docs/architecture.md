# Architecture Technique — `voice2Notes`

## 1. Principes directeurs

1. **Local-First & Git-backed** : Toutes les notes sont des fichiers Markdown (`.md`) standards stockés dans un dépôt Git local. L'application reste 100 % utilisable hors-ligne (prise de note en `_inbox/`, consultation, édition manuelle).
2. **Empreinte minimale** : Aucun modèle IA lourd embarqué, aucun runtime Electron ou Node.js dans l'application. Backend natif Rust + Tauri v2 + Web Components Light-DOM [`dot-stash`](https://github.com/jezoock/dot-stash).
3. **Human-in-the-loop** : Le moteur IA propose un plan de classement structuré (résumé + diff des opérations) avant toute écriture définitive dans les dossiers de thèmes.
4. **Cœur partagé Mobile + Desktop** : Toute la logique métier vit dans `core/` (crates Rust purs compilables sans dépendances GUI), consommée par `app/src-tauri` sur Android (Phase 1) puis Linux / Windows / macOS (Phase 3).

---

## 2. Structure du Vault Git Markdown

```text
vault/
├── .git/
├── .voice2notes/
│   ├── config.json            # Thèmes, aliases vocaux, stratégie FreeLLMAPI
│   └── workflows/             # (Phase 2) Workflows DAG JSON
├── _inbox/                    # Notes brutes en attente de validation ou hors-ligne
│   └── 2026-11-28_1430_note-brute.md
├── Theme-A/
│   ├── _index.md              # Résumé de thème pour guider le LLM
│   └── idees-produit.md
└── Personnel/
    └── taches.md
```

### Format Frontmatter YAML

```yaml
---
id: "550e8400-e29b-41d4-a716-446655440000"
title: "Idées produit"
theme: "Theme-A"
tags: ["idee", "mobile"]
created_at: "2026-11-28T14:30:00Z"
updated_at: "2026-11-28T14:35:00Z"
source: "voice"
---
```

---

## 3. Failover `FreeLLMAPI` (Téléphone → Serveur Backup)

L'application interroge par défaut l'instance `FreeLLMAPI` exécutée **localement sur le téléphone** (`http://127.0.0.1:3001/v1`).

Le routeur `core/llm-client` bascule automatiquement sur l'**instance serveur de backup** (si elle est configurée, activée et joignable) dans l'un des cas suivants :

1. **Épuisement proactif des modèles compétents** : `GET /v1/models?execution_status=ready` sur l'instance primaire ne retourne aucun modèle éligible (ex. tous les modèles de la politique de compétence sont `exhausted` ou `needsKey`).
2. **Erreur quota / surcharge en cours d'appel** : réponse HTTP `429 Too Many Requests`, `502`, `503`, `504` ou code d'erreur `quota_exceeded` / `all_providers_exhausted`.
3. **Indisponibilité locale** : l'instance primaire sur le téléphone est arrêtée ou dépasse le timeout court configuré.

Un **circuit-breaker** place temporairement l'instance primaire en cooldown (ex. 60 secondes) avant de la re-sonder automatiquement afin de reprendre le traitement local dès le renouvellement des quotas.

Si ni l'instance primaire ni l'instance de backup ne sont disponibles, la dictée est sauvegardée dans `_inbox/` (avec commit Git local) pour traitement ultérieur automatique.

---

## 4. Synchronisation & Backends

| Priorité | Backend | Rôle | Stratégie anti-corruption |
| :--- | :--- | :--- | :--- |
| **Défaut** | **Local + Git Remote** (GitHub / GitLab / Gitea / SSH) | Stockage principal et sync multi-appareils | `fetch` / `merge` / `push` Git natif |
| **Backup 1** | **FTP / SFTP** | Sauvegarde distante optionnelle | Miroir du working tree Markdown (hors `.git/`) + manifeste SHA-256 ou archive `.bundle` |
| **Backup 2** | **Google Drive** | Sauvegarde distante optionnelle | Sync REST OAuth2 PKCE du working tree Markdown (hors `.git/`) |

---

## 5. Phase 2 : Moteur d'Automatisation Embarqué

En remplacement de `n8n` (trop lourd pour mobile), `core/workflow-engine` exécute des graphes acycliques dirigés (DAG) déclarés en JSON dans `.voice2notes/workflows/` :
- **Déclencheurs** : commande vocale, intention LLM, événement de note (création/modification), planification locale.
- **Actions** : opérations `git-vault`, appel `llm-client`, synthèse vocale TTS, intents natifs Android (rappels/calendrier/notifications), requête HTTP Webhook générique.
