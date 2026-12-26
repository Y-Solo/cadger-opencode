# opencode-cadger — Cadger pour OpenCode

Le LLM à la demande de ton **PC gaming** dans **OpenCode** (V2, CLI et Desktop) :
OpenCode voit un fournisseur **Cadger** qui liste les modèles installés sur le PC
gaming ; une requête réveille le PC en **Wake-on-LAN** s'il dort, attend qu'il
serve, bascule sur le modèle choisi dans la liste déroulante d'OpenCode, puis
transmet la requête au relais OpenAI-compatible de cadger.

- **Un seul fournisseur, uniquement les modèles installés** : la liste
  déroulante d'OpenCode n'affiche que les modèles réellement installés sur le PC
  gaming (`cadger/file:Qwen4….gguf`, `cadger/file:Qwen3.6….gguf`, …). Choisir un
  modèle dans la liste bascule le PC sur ce modèle (le contexte, le cache KV et
  le lecteur d'images sont conservés). Les offres non installées ne sont jamais
  affichées. Tant qu'aucun modèle installé n'est connu (premier démarrage PC
  endormi sans cache), une entrée de repli **« Cadger — modèle actif du PC »**
  reste proposée ; dès que les vrais modèles sont connus, elle disparaît de la
  liste (OpenCode refuse un modèle désactivé dans une session : une session qui
  l'aurait choisie avant ce premier rafraîchissement demande simplement de
  resélectionner un modèle).
- **Réveil automatique** : avant chaque requête au fournisseur Cadger (agent,
  titre de session, compaction, génération), le plugin vérifie l'état du PC. S'il
  dort, il envoie le paquet magique et attend l'événement `serving` (SSE
  `/api/v1/events`), puis la requête part normalement. Aucune attente de 6 h :
  un PC utilisé par un humain (`human`) ou éteint pour ce démarrage (`off`) n'est
  jamais réveillé et la requête échoue avec un message clair.
- **Tout piloter depuis OpenCode Desktop** : `Réglages > Cadger` reprend
  **toutes les fonctions du plugin Hermes**, pour qu'un utilisateur d'OpenCode
  seul n'ait jamais besoin de Hermes :
  - **Connexion** : URL, jeton, MAC Wake-on-LAN, délai de réveil, carte d'état
    (prêt / endormi / utilisé par quelqu'un / jeton refusé, modèle actif,
    contexte/KV/vision, inactivité avant extinction auto, requêtes en cours),
    réveil, liste des modèles installés.
  - **Modèles** : modèle actif et tuning (contexte, cache KV, vision),
    modèles installés (utiliser / supprimer), offres téléchargeables de la
    bibliothèque (avec lecteur d'images), ajout d'un GGUF par URL, suivi des
    téléchargements.
  - **Moteur** : `engine.env` éditable (variables `TUNE`, `MTP`,
    `VRAM_RESERVE`…), benchmark (modes déclarés par le moteur), journal du
    moteur, diagnostic de l'installation.
  - **Système** : extinction automatique (`idle_timeout`), mises à jour
    automatiques du moteur et de cadger, choix du moteur actif, vérification
    des mises à jour, redémarrage du moteur, opérations en cours.
- **Outils pour l'agent** (mêmes fonctions que les outils Hermes) :
  `cadger_status`, `cadger_wake` (`wait`), `cadger_models`, `cadger_model`
  (modèle + tuning), `cadger_bench`, `cadger_logs`, `cadger_doctor`,
  `cadger_restart`, `cadger_refresh_models`.
- Seules les fonctions propres à Hermes (journal des réveils du client Hermes,
  sauvegarde/restauration du profil Hermes) ne sont pas reprises : elles
  concernent la configuration Hermes elle-même, pas le PC gaming.

## Prérequis

- **OpenCode V2** (testé avec 2.6.6, CLI et Desktop). Le plugin n'utilise que
  l'API publique des plugins V2.
- **cadger** installé et configuré sur le PC gaming (API v1 : `/api/v1/state`,
  `/api/v1/events`, `/api/v1/models/library`, `/api/v1/model`, relais `/v1`),
  avec le **Wake-on-LAN** activé dans le BIOS et la carte réseau si tu veux le
  réveil à la demande.

## Installation

Une commande, dans OpenCode :

```sh
opencode plugin add github:Y-Solo/cadger-opencode
```

Équivalents :

```sh
opencode plugin add github:Y-Solo/cadger-opencode#v0.2.0      # version précise d'un tag
opencode plugin add github:Y-Solo/cadger-opencode#<commit>    # commit précis
```

Le plugin s'installe **directement depuis GitHub** : aucun compte npm n'est
nécessaire, ni pour toi ni pour les utilisateurs. Un dépôt sans tag
(`github:Y-Solo/cadger-opencode`) **reste sur la version installée** : rien ne
change tout seul. `opencode plugin check` signale les nouveautés,
`opencode plugin update` les installe quand tu le décides (ou passe par un tag
précis pour épingler une version).

> L'interface Desktop n'a pas d'installeur de plugins : l'installation se fait
> par cette commande (ou un script qui la lance), puis **tout se configure dans
> `Réglages > Cadger`**. `Réglages > Extensions > Plugins` liste ensuite le plugin
> et permet de l'activer/désactiver ou de le recharger si besoin.

## Configuration

### Depuis OpenCode Desktop (recommandé)

`Réglages > Cadger` :

| Champ | Exemple | Remarque |
|---|---|---|
| URL du PC gaming | `http://192.168.10.204:8081` | adresse imprimée par l'installeur cadger, sans `/v1` (elle est acceptée aussi) |
| Jeton API | `…` | jeton cadger du PC gaming (aussi la clé OpenAI du relais) |
| Adresse MAC (Wake-on-LAN) | `18:c0:4d:29:79:d8` | MAC de la carte réseau filaire du PC gaming |
| Délai de réveil (secondes) | `300` | temps maximal d'un démarrage à froid + chargement du modèle (10 à 3600) |

Clique sur **Enregistrer** : le fournisseur Cadger et la liste des modèles sont
enregistrés tout de suite. Les valeurs sont stockées côté serveur OpenCode
(`ctx.storage` du plugin), pas dans `opencode.json`.

### Par options ou variables d'environnement (facultatif)

Les réglages enregistrés dans l'interface ont toujours priorité. Sinon :

```jsonc title="opencode.jsonc"
{
  "plugins": [
    {
      "package": "github:Y-Solo/cadger-opencode",
      "options": {
        "url": "http://192.168.10.204:8081",
        "mac": "18:c0:4d:29:79:d8",
        "wakeTimeout": 300
      }
    }
  ]
}
```

Variables d'environnement : `CADGER_URL`, `CADGER_TOKEN`, `CADGER_MAC`,
`CADGER_WAKE_TIMEOUT`, `CADGER_REFRESH_INTERVAL` (secondes entre deux relectures
de la bibliothèque du PC, défaut 60, 0 = désactivé). Le jeton n'est pas mis dans
`opencode.json` par défaut : saisis-le dans `Réglages > Cadger` (champ masqué).

## Utilisation

1. Ouvre la liste des modèles d'OpenCode et choisis le fournisseur **Cadger**.
2. Choisis un modèle installé (`cadger/file:Qwen4-….gguf`, …) : si le PC ne
   sert pas ce modèle, il bascule dessus avant de répondre (le moteur recharge
   le modèle, compte ~20 à 60 s selon la machine). Si aucun modèle installé
   n'est encore connu (PC endormi sans cache), la liste ne contient que
   **`Cadger — modèle actif du PC`** : elle réveille le PC et utilise le modèle
   déjà chargé sans rien basculer, puis les vrais modèles remplacent cette
   entrée au rafraîchissement suivant.
3. Envoie ton message. Si le PC dort, la requête attend le réveil (≈ 50 s en
   général) puis part ; si le PC est utilisé par quelqu'un ou éteint pour ce
   démarrage, tu obtiens immédiatement un message clair.

Les modèles installés sont relus au démarrage, **automatiquement toutes les
60 s** (option `refreshInterval`, en secondes ; 0 désactive), à chaque requête
quand la liste a vieilli ou que le PC vient d'être réveillé, via le bouton
**Rafraîchir les modèles** et via l'outil `cadger_refresh_models`. Chaque
instance du plugin (OpenCode en charge une par dossier/projet) relit ainsi la
bibliothèque pour son propre emplacement : un modèle téléchargé depuis Hermes,
la page cadger ou un autre client apparaît tout seul dans la liste déroulante,
sans redémarrage. La relecture ne réveille jamais le PC et ne recharge le
fournisseur que si la liste ou la fenêtre de contexte a changé. La liste est
mise en cache : elle reste visible PC éteint. La fenêtre de contexte affichée
par OpenCode suit celle du PC (relue à chaque état `serving`).

### Messages d'erreur

| Situation | Message |
|---|---|
| URL non configurée | L'URL du PC gaming n'est pas configurée dans le plugin Cadger (Réglages > Cadger). |
| PC utilisé par un humain (`human`) | Le PC gaming est en cours d'utilisation par quelqu'un : réessaie quand il sera libre. |
| PC éteint pour ce démarrage (`off`) | Le PC gaming a été utilisé : il doit être éteint puis réveillé (Wake-on-LAN) pour redevenir disponible. |
| Extinction en cours | Le PC gaming est en train de s'éteindre : réessaie dans un instant. |
| PC endormi sans MAC | Le PC gaming est endormi et aucune adresse MAC de réveil n'est configurée dans le plugin Cadger (Réglages > Cadger). |
| Réveil trop long | Le PC gaming ne s'est pas réveillé à temps. |
| Jeton refusé | Le jeton du plugin Cadger a été refusé par le PC gaming. |
| Modèle disparu de la bibliothèque | Le modèle choisi est introuvable sur le PC gaming : … (rafraîchis la liste des modèles dans Réglages > Cadger). |

## Outils pour l'agent

| Outil | Rôle |
|---|---|
| `cadger_status` | état complet du PC : phase, moteur, modèle actif et tuning, inactivité avant extinction auto, requêtes en cours, benchmark, modes de benchmark, modèles installés — ne réveille pas le PC |
| `cadger_wake` | réveille le PC (Wake-on-LAN) ; `wait=true` attend qu'il serve (ne réveille jamais un PC `human`/`off`) |
| `cadger_models` | modèle actif, modèles installés, offres téléchargeables de la bibliothèque |
| `cadger_model` | choisit le modèle actif (`ref`) et/ou règle le tuning (`context`, `kv`, `vision`) ; sans argument liste le modèle actif et les modèles connus |
| `cadger_bench` | liste les modes de benchmark, en démarre un (`mode`), ou suit une opération (`operation_id`) |
| `cadger_logs` | fin du journal du moteur (1 à 500 lignes) + dernière sortie de lancement |
| `cadger_doctor` | diagnostic de l'installation cadger sur le PC gaming |
| `cadger_restart` | redémarre le moteur avec ses réglages actuels |
| `cadger_refresh_models` | relit la liste des modèles installés et la fenêtre de contexte (liste déroulante d'OpenCode) |

## Comment ça marche

- **Part Server** (`src/index.ts`, `@opencode/plugin`) :
  - `ctx.provider.transform` ajoute le fournisseur `cadger`
    (`@opencode/ai/providers/openai-compatible`, `baseURL` = `http://<pc>:8081/v1`,
    `apiKey` = jeton) et ses modèles (`Model.Info`) : uniquement les modèles
    installés ; l'entrée de repli `cadger/cadger` n'est enregistrée que si
    aucun modèle installé n'est connu (OpenCode refuse un modèle désactivé dans
    une session, un repli masqué n'est donc pas possible) ;
  - `ctx.session.hook("http.request", …, { providerID: "cadger" })` réveille /
    bascule le modèle avant chaque requête du fournisseur, avec `AbortSignal`
    (arrêter le tour annule l'attente) ;
  - `ctx.rpc` expose `status`, `getSettings`, `setSettings`, `refreshModels`,
    `wake`, et `api` — un passe-plat **sur liste blanche** vers les routes
    `/api/v1/*` du contrôleur (état, modèles, bibliothèque, moteur, `engine.env`,
    benchmark, journal, diagnostic, réglages, opérations, mises à jour,
    redémarrage), la même surface que le tableau de bord Hermes. Toute autre
    route est refusée avant tout appel réseau ;
  - `ctx.storage` garde les réglages, le cache de la bibliothèque et les durées
    mesurées (dernier réveil).
- **Client cadger** (`src/core/cadger.ts`) : un seul fichier sans dépendance
  (fetch, SSE + repli polling, Wake-on-LAN via `node:dgram`, construction du
  corps `POST /api/v1/model` en conservant contexte/KV/vision). Même logique
  que le provider Hermes (`cadger-hermes`).
- **Part GUI Desktop** (`gui/plugin.toml` + `gui/init.ts`, contrat `1.15`) :
  une page de réglages à 4 onglets (Connexion, Modèles, Moteur, Système) qui
  appelle le RPC du serveur ; toute la logique et les appels au PC restent
  côté serveur. Volontairement mince et isolée : si une mise à jour de Desktop
  casse le GUI, le fournisseur, le réveil et les outils continuent de
  fonctionner côté serveur.

### Pourquoi ça ne casse pas aux mises à jour

- Uniquement l'API V2 **documentée** : `Plugin.define`, `ctx.provider.transform`,
  `ctx.session.hook`, `ctx.tool.transform`, `ctx.rpc`, `ctx.storage`, `ctx.options`.
  Aucun import interne d'OpenCode, aucun hook `experimental.*`.
- Le contrat avec le PC gaming est son API v1 stable ; le plugin est un simple
  client HTTP/SSE du contrôleur cadger.
- Version du plugin épinglée : `opencode plugin add github:Y-Solo/cadger-opencode`
  ne se met pas à jour tout seul ; `opencode plugin update` reste volontaire
  (ou installe un tag précis `#vX.Y.Z`). Aucune dépendance à npm : installation
  et versions passent par GitHub uniquement.
- La CI teste le paquet contre `@opencode/plugin` épinglé (2.6.7) et un faux
  serveur cadger ; `tests/e2e/run.ts` rejoue les scénarios contre un vrai
  OpenCode isolé (réveil, bascule, erreur `human`).

## Sécurité

- Le jeton est stocké dans le stockage serveur du plugin (base OpenCode) et
  envoyé seulement au PC gaming (`Authorization: Bearer …`), jamais à un tiers.
- Le champ jeton de la page de réglages est masqué (`secure`).
- Le RPC `api` du GUI n'atteint que les routes cadger explicitement autorisées
  (liste blanche méthode + chemin, requête `lines` bornée) ; pas de proxy
  arbitraire.
- Le plugin ne lance aucun processus et n'écrit aucun fichier : réseau LAN
  (HTTP/SSE + un datagramme UDP Wake-on-LAN) uniquement.
- Comme pour Hermes : le PC gaming n'expose pas TLS sur le LAN ; utilise-le sur
  un réseau de confiance.

## Développement

```sh
npm install
npm run typecheck   # src/ (serveur) + gui/ (Desktop, contrat 1.15)
npm test            # tests unitaires (client cadger + plugin avec un faux ctx)
OPENCODE_CLI=/chemin/vers/opencode-cli npx tsx tests/e2e/run.ts
```

`tests/fake-cadger.ts` imite le contrôleur et le relais cadger (état, SSE,
bibliothèque, bascule de modèle, chat streaming). `tests/e2e/run.ts` lance un
OpenCode réel en mode isolé (dossiers XDG temporaires, `--standalone`) : rien
n'est écrit dans ta configuration OpenCode.

### Versions et releases (mainteneur)

Aucune publication npm : les versions sont des **tags GitHub**.

1. Bumper la version à l'identique dans `package.json` et `gui/plugin.toml`
   (ex. `0.2.0`), commit sur `main`.
2. Pousser le tag :

   ```sh
   git tag v0.2.0
   git push origin v0.2.0
   ```

3. `.github/workflows/release.yml` vérifie que le tag correspond aux deux
   versions, relance `npm ci`, le typecheck et les tests, puis crée la
   **GitHub Release** (`gh release create --generate-notes`).
4. Les utilisateurs installent `github:Y-Solo/cadger-opencode` (et mettent à
   jour avec `opencode plugin update`) ou épinglent `github:Y-Solo/cadger-opencode#v0.2.0`.

## Licence

MIT — voir [LICENSE](LICENSE). Cadger et opencode-cadger sont des projets
indépendants, non affiliés à OpenCode.
