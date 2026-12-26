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
- **Réglages dans OpenCode Desktop** : `Réglages > Cadger` (URL du PC, jeton,
  MAC de réveil, délai de réveil), carte d'état (prêt / endormi / utilisé par
  quelqu'un / jeton refusé, modèle actif, contexte/KV/vision), boutons
  « Réveiller le PC gaming », « Actualiser l'état » et « Rafraîchir les
  modèles », liste des modèles installés.
- **Outils pour l'agent** : `cadger_status`, `cadger_wake`,
  `cadger_refresh_models`.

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
opencode plugin add github:Y-Solo/cadger-opencode#v0.1.1      # version précise d'un tag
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
`CADGER_WAKE_TIMEOUT`. Le jeton n'est pas mis dans `opencode.json` par défaut :
saisis-le dans `Réglages > Cadger` (champ masqué).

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

Les modèles installés sont relus au démarrage et via **Rafraîchir les modèles**
(ou l'outil `cadger_refresh_models`). La liste est mise en cache : elle reste
visible PC éteint. La fenêtre de contexte affichée par OpenCode suit celle du PC
(relue à chaque état `serving`).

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
| `cadger_status` | état du PC (phase, modèle actif, contexte/KV/vision) et modèles installés — ne réveille pas le PC |
| `cadger_wake` | réveille le PC (Wake-on-LAN) et attend qu'il serve |
| `cadger_refresh_models` | relit la liste des modèles installés et la fenêtre de contexte |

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
    `wake` pour le GUI et pour tout client OpenCode ;
  - `ctx.storage` garde les réglages, le cache de la bibliothèque et les durées
    mesurées (dernier réveil).
- **Client cadger** (`src/core/cadger.ts`) : un seul fichier sans dépendance
  (fetch, SSE + repli polling, Wake-on-LAN via `node:dgram`, construction du
  corps `POST /api/v1/model` en conservant contexte/KV/vision). Même logique
  que le provider Hermes (`cadger-hermes`).
- **Part GUI Desktop** (`gui/plugin.toml` + `gui/init.ts`, contrat `1.15`) :
  une page de réglages qui appelle le RPC du serveur. Volontairement mince et
  isolée : si une mise à jour de Desktop casse le GUI, le fournisseur et le
  réveil continuent de fonctionner côté serveur.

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
   (ex. `0.1.1`), commit sur `main`.
2. Pousser le tag :

   ```sh
   git tag v0.1.1
   git push origin v0.1.1
   ```

3. `.github/workflows/release.yml` vérifie que le tag correspond aux deux
   versions, relance `npm ci`, le typecheck et les tests, puis crée la
   **GitHub Release** (`gh release create --generate-notes`).
4. Les utilisateurs installent `github:Y-Solo/cadger-opencode` (et mettent à
   jour avec `opencode plugin update`) ou épinglent `github:Y-Solo/cadger-opencode#v0.1.1`.

## Licence

MIT — voir [LICENSE](LICENSE). Cadger et opencode-cadger sont des projets
indépendants, non affiliés à OpenCode.
