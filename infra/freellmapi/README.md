# Déploiement `FreeLLMAPI` pour `voice2Notes`

`voice2Notes` fonctionne avec une architecture à **deux niveaux** basée sur [tashfeenahmed/freellmapi](https://github.com/tashfeenahmed/freellmapi) :

1. **Instance Primaire (sur le téléphone)** : exécutée localement sur `http://127.0.0.1:3001/v1` (via l'application mobile FreeLLMAPI ou Termux).
2. **Instance Backup (sur serveur personnel)** : optionnelle, interrogée automatiquement dès que l'instance primaire est hors-ligne ou que la réserve de tokens des modèles compétents est épuisée (`execution_status != ready` ou erreur HTTP `429`/`503`).

---

## 1. Instance Primaire sur Android (Téléphone)

Deux possibilités officielles :
- **App FreeLLMAPI Android** (Play Store : `co.freellmapi.app`)
- **Termux** (depuis F-Droid, Node.js >= 22.13) : voir le [guide Termux officiel](https://github.com/tashfeenahmed/freellmapi/blob/main/docs/en/install/02-android-termux.md).

Une fois démarrée :
- **URL Primaire** dans `voice2Notes` : `http://127.0.0.1:3001/v1`
- **Clé API** : la clé unifiée générée dans le tableau de bord FreeLLMAPI (*Keys*).

---

## 2. Instance Backup sur Serveur (Docker)

Utilise un jeu de comptes/clés fournisseurs distinct (ou des quotas supplémentaires) afin de prendre le relais automatiquement.

```bash
cd infra/freellmapi
cp .env.example .env
# Générer et renseigner ENCRYPTION_KEY dans .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
docker compose up -d
```

### Accès sécurisé depuis le téléphone

> **Important** : n'expose pas le port `3001` en clair sur Internet.

Options recommandées :
- **Tailscale** (le plus simple et sécurisé) : installer Tailscale sur le serveur et le téléphone, puis utiliser `http://<ip-tailscale>:3001/v1` ou `https://<machine>.ts.net/v1` via `tailscale serve`.
- **Reverse Proxy HTTPS** (Caddy / Nginx + Let's Encrypt) pointant vers `127.0.0.1:3001`.

### Paramétrage dans `voice2Notes`

- **URL Backup** : `https://mon-serveur.example.com/v1` (ou URL Tailscale)
- **Clé API Backup** : clé unifiée de l'instance serveur
- **Stratégie recommandée** :
  - Nettoyage & classement : `auto:smart` (ou profil nommé `auto:voice2notes` créé dans le dashboard)
  - Tâches rapides : `auto:fast`
  - Transcription audio haute précision : `/v1/audio/transcriptions` (`auto`)
