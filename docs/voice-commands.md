# Spécification des Commandes Vocales — `voice2Notes`

En mode dictaphone, le flux de reconnaissance vocale local analyse les segments en temps réel pour intercepter les directives de contrôle sans interrompre la prise de note.

## 1. Mot de réveil (Wake Word)

- **Défaut** : `Application` (insensible à la casse et aux accents ; personnalisable dans les paramètres, ex. `Note`, `Assistant`).
- Une commande n'est interprétée comme directive système que lorsqu'elle débute par le mot de réveil (suivi éventuellement d'une virgule ou d'une courte pause).

## 2. Grammaire MVP (Phase 1)

| Intention | Exemples de formulations (FR) | Effet | Feedback haptique |
| :--- | :--- | :--- | :--- |
| **Définir le thème cible** | `Application organise dans Thème A` / `Application classe dans Projet X` / `Application thème Personnel` | Associe la session (ou le segment courant) au dossier/thème cible | 1 vibration courte |
| **Créer un nouveau document** | `Application nouveau document Compte rendu` / `Application crée note Idées` | Suggère la création explicite d'un fichier `.md` nommé | 1 vibration courte |
| **Cibler un document existant** | `Application ajoute dans Liste courses` | Suggère l'ajout dans le document existant correspondant | 1 vibration courte |
| **Nouvelle section** | `Application nouvelle section Budget` | Insère un marqueur de section `## Budget` dans la dictée | 1 vibration courte |
| **Annuler le dernier segment** | `Application annule` / `Application supprime dernière phrase` | Retire le dernier segment dicté du tampon | 2 micro-vibrations |
| **Pause / Reprise** | `Application pause` / `Application reprends` | Met en pause ou reprend la capture | 1 vibration moyenne |
| **Terminer & Traiter** | `Application termine` / `Application fin de note` / `Application stop` | Arrête le dictaphone, lance la transcription finale + l'analyse FreeLLMAPI | 2 vibrations courtes |

## 3. Règles de nettoyage

- Les directives détectées sont extraites en **métadonnées structurées** (`VoiceDirectives`) et **retirées du corps de la note** avant le passage au LLM.
- Si l'utilisateur dicte plusieurs directives de thème dans une même session, la dictée est segmentée par thème pour permettre au classeur IA de proposer des opérations dans plusieurs dossiers.

## 4. Extensions Phase 2 (Assistant Vocal)

En Phase 2, les commandes non-dictée seront routées vers `core/workflow-engine` :
- `Application cherche ...` / `Application qu'est-ce que j'ai noté sur ...` → interroge le dépôt Git + réponse TTS.
- `Application lance [nom du workflow]` → déclenche un workflow DAG embarqué.
