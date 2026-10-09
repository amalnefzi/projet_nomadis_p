# Assistant Nomadis local

Le bouton Assistant Nomadis apparait apres connexion. Les conversations restent
en memoire du navigateur et sont effacees a la deconnexion ou au rechargement.
Choisir Auto, Tounsi, Francais ou English. Le modele recoit le guide Nomadis et,
si necessaire, une source de donnees demandee par un outil en lecture seule.
Les salutations seules (aaslema, bonjour, hello, etc.) recoivent un accueil
predefini dans la langue choisie, sans appel a Ollama ni a la base et sans attendre
une generation deja en cours. Une phrase contenant une salutation suivie d'une
question metier utilise le traitement normal. Les questions generales recoivent
uniquement les paragraphes pertinents du guide, avec l'introduction et les limites.
Les generations de reponse sont limitees a 192 tokens, la selection de source a 128.

Pendant une generation, le bouton Arreter interrompt le navigateur, les appels
Node/Flask et la connexion HTTP de generation Ollama. Le brouillon reste editable.
Modifier sur une question permet de la corriger et de la renvoyer ; les reponses
et questions suivantes sont remplacees lors du nouvel envoi. Une nouvelle
discussion interrompt aussi la generation en cours. Les reponses tardives d'une
requete annulee ne peuvent pas etre ajoutees a la nouvelle conversation.
L'annulation porte un identifiant unique et ne peut cibler que la requete active
du meme utilisateur. Les etapes plan/reponse partagent cet identifiant ; une
annulation recue avant le demarrage empeche la generation suivante de partir.

Architecture : React -> Node (JWT et autorisation) -> Flask -> Ollama local.
Pour les questions non couvertes par les analyses directes, le modele choisit une source ; Node valide ce choix et les parametres, lit les
donnees et demande ensuite la reponse a Flask. Le modele ne recoit ni JWT,
ni mot de passe, ni acces SQL. Les routes Flask du chatbot exigent une signature
HMAC liee au chemin et au corps, avec le secret partage Node/Flask.

## Demarrage Windows

Ollama est deja installe sur ce PC. Dans un terminal PowerShell :

```powershell
$env:OLLAMA_NO_CLOUD = '1'
ollama serve
```

Si Ollama est deja demarre, ne pas lancer un second serveur. Pour garantir le
mode sans cloud, lancer le serveur avec cette variable. `ollama list` affiche
les modeles disponibles. Le modele par defaut est `phi3:latest`, deja present
sur ce PC. Dans `optimisation_tournee_api/.env`, on peut changer :

```dotenv
OLLAMA_BASE_URL=http://127.0.0.1:11434
CHAT_MODEL=phi3:latest
CHAT_TIMEOUT_SECONDS=240
```

`JWT_SECRET` doit etre configure dans le meme .env charge par Node et Flask.
Un `CHAT_INTERNAL_SECRET` partage peut le remplacer pour les signatures chatbot.
Redemarrer Flask et Node apres un changement de configuration.

Depuis `optimisation_tournee_api`, lancer `python api_ia.py` et `node server.js`
dans deux terminaux. Depuis `optimisation_tournee_front`, lancer `npm.cmd run dev`.
Le serveur Ollama fonctionne sur 11434, Flask sur 5001 et Node sur 5000.

Pour Flask sous Docker et Ollama sur le PC hote : definir
`OLLAMA_BASE_URL=http://host.docker.internal:11434` et rendre Ollama accessible
depuis Docker. Le localhost du conteneur ne designe pas le PC hote.

## Sources disponibles

### Analyses directes des donnees

Les demandes d'analyse de ventes, d'un client, de reactivation et d'une tournee
utilisent directement les donnees et calculs serveur, sans attendre Ollama.
Le rapport compare deux periodes de meme duree : CA des documents, clients
acheteurs, nombre de documents, montant moyen, variation et contributions par
client a la baisse ou a la hausse. Il montre aussi les anciens acheteurs sans
document sur la nouvelle periode et une decomposition arithmetique entre volume
de documents et valeur moyenne. Les suggestions de reactivation restent des
candidats a verifier, jamais un plan optimise ni une preuve de cause de baisse.

Sans date explicite, le rapport couvre les 7 derniers jours termines et les
compare aux 7 jours precedents. Les dates et le perimetre sont affiches. Les
dates ISO, aujourd'hui, hier, ce mois, mois dernier et une periode de N derniers
jours (31 maximum) sont reconnus. Le calendrier suit Africa/Tunis, comme l'API.
Un commercial est force sur son propre code dans les deux periodes et dans la
recherche client ; un manager peut filtrer un commercial.

Les analyses de tournees comparent previsions et ventes seulement pour les
clients dont les deux valeurs sont connues. Pour une tournee de recouvrement,
elles comparent l'objectif aux montants payes saisis dans les resultats de visite.
Les inconnues et resultats en attente ne sont pas convertis en zero. La lecture
du detail verifie le perimetre avant de calculer les statistiques.

Exemples : « 3lech ventes na9sou ? », « Analyse les ventes des 7 derniers jours »,
« Analyze client CODE from 2026-10-01 to 2026-10-03 », « Which clients should I
visit? », « Analyse tournee CODE », « Analyse tournee recouvrement CODE ».
Les reponses sont disponibles en francais, anglais ou tunisien Arabizi.

### Lectures pour les autres questions

- Guide fonctionnel : `nomadis_chat_knowledge.md` (a enrichir au fil des changements).
- Clients actifs : recherche par code ou nom, avec requete SQL parametree.
- Ventes historiques : documents enregistres sur une periode de 31 jours maximum.
- Tournees validees : dashboard, sales, next-best-visits, recovery-coverage.
- Detail d'une tournee : code exact et moteur necessaires, avec les donnees
  disponibles dans la reponse existante (clients, previsions, execution).

Un commercial est limite a son propre code pour ces lectures ; un manager peut
consulter tous les commerciaux ou demander un code specifique. Un detail de
tournee hors perimetre est refuse. L'assistant ne genere ni ne valide de plan.
Les demandes hors de ces sources doivent conduire a une precision ou une limite
explicite, pas a une invention. Les listes et contextes tronques sont signales.

Exemples : « Comment preparer une tournee ? », « Explain predicted vs actual
sales », « Ventes du 2026-10-01 au 2026-10-03 », « Cherche le client ABC »,
« Montre les tournees de recouvrement aujourd'hui », « Explique la tournee
CODE dans next-best-visits ». Une seule source metier est lue par message.

La qualite des langues et du choix d'outil depend du modele local, notamment pour
l'Arabizi. Les instructions multilingues sont en place ; verifier les reponses
avec des exemples metier avant un usage general. Aucun fine-tuning n'est lance.
Sur ce PC, phi3 utilise le CPU. Une verification avec 8192 tokens a depasse
120 secondes ; une seconde avec 4096 tokens a aussi depasse 240 secondes.
Les courtes conversations utilisent 4096 tokens ; le delai par generation est
de 240 secondes par defaut. Les questions generales de fonctionnement reconnues
evitent l'etape de selection de source. Les codes et dates inventes par le modele
sont refuses avant toute lecture.

Un essai reel avec tinyllama a confirme la liaison Flask/Ollama (HTTP 200 en
76 secondes), mais sa reponse a invente une comparaison de ventes. Il n'est donc
pas retenu comme modele par defaut. La vitesse et la fiabilite du modele sur ce
PC restent a ameliorer ; les tests logiciels ne valident pas la qualite metier
ou les trois langues. Cette integration est une premiere version a evaluer.

## Verification

```powershell
python -m pytest tests/test_nomadis_chat.py -q
node --test tests/nomadis_chat.test.cjs
```

`GET /api/chat/status` et `POST /api/chat` passent par Node avec le JWT habituel.
Le POST accepte `messages` (roles user/assistant) et `language` (auto/tn/fr/en).
Les deux routes Flask internes de generation sont `/api/chat/plan` et `/api/chat`.
Les conversations sont limitees a 13 messages, 4000 caracteres par message et
16000 caracteres au total. Deux conversations peuvent etre traitees en parallele
au maximum ; une seule requete par utilisateur. Une erreur Ollama ne degrade
pas les endpoints existants de prediction et de planification.

API Ollama utilisee : https://docs.ollama.com/api/chat
Mode local et configuration : https://docs.ollama.com/faq
