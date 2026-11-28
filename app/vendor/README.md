# Vendor assets

Placer ici l'archive release de `dot-stash` :

```sh
gh release download v0.2.0 --repo jezoock/dot-stash --pattern 'dot-stash-*.tgz' --dir app/vendor
```

En CI (`.github/workflows/ci.yml`), cette archive est téléchargée automatiquement si elle n'est pas committée.
