# Consultation des plans

Une generation operationnelle reste reservee a aujourd hui ou au futur (fuseau Africa/Tunis).
Les trois moteurs sauvegardent automatiquement un instantane de chaque generation reussie,
y compris les plans partiels et les plans vides. Le stockage doit reussir avant la reponse HTTP.
La table `tour_plan_drafts` est creee automatiquement a sa premiere utilisation ; la migration
`006_create_tour_plan_drafts.sql` permet aussi de la preparer au deploiement.

Les grands instantanes sont compresses sans perte. Si la requete depasse encore
`max_allowed_packet`, la requete de generation et le resultat sont compresses et
stockes en morceaux dans `tour_plan_draft_chunks` (migration `007`, creation automatique).
Le brouillon et tous ses morceaux sont sauvegardes dans une seule transaction.
La consultation reconstitue les donnees et verifie leur integrite ; les anciens
brouillons JSON et compresses restent lisibles.

Dans ? Consulter les plans ?, les brouillons sont des instantanes en lecture seule : consulter
un brouillon ne recalcule pas les previsions et ne valide ni ne demarre une tournee.
Les plans generes avant cette fonctionnalite et jamais sauvegardes ne sont pas recuperables.

Les listes de tournees validees et de brouillons acceptent `page` (1 par defaut) et
`page_size` (50 par defaut, 200 maximum). La reponse inclut `pagination.page`,
`pagination.page_size` et `pagination.has_more`. Les filtres `date` ou
`date_from` / `date_to` restent applicables sur toutes les pages. Les brouillons multi-jours
sont recherches par chevauchement avec la periode ; les tournees validees par leur date de visite.

- `GET /api/tournees/drafts` : filtres `mode`, date/periode, `commercial_code`, `tournee_code`.
- `GET /api/tournees/drafts/:draftCode` : requete et resultat figes de la generation.
- `GET /api/tournees/history/sales` : ventes observees par date/periode et commercial du document.

Le rapport de ventes reelles ne relance pas l IA et ne remplace jamais les quantites reelles
par un panier predit. Les previsions anciennes se consultent dans les instantanes sauvegardes.
Pour le calcul historique du recouvrement, les effets de visite proviennent du dernier evenement
du journal connu a la date de reference ; les paiements sont bornes a cette date et la lecture
historique ne met pas a jour la reconciliation des visites actuelles.
