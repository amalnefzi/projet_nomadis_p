# Nomadis — connaissance de l'assistant

Nomadis aide a planifier et suivre les tournees commerciales de vente et de
recouvrement. Il comporte un dashboard, un planificateur de couverture vente,
un planificateur de recouvrement et des panneaux de consultation des plans.

Pour preparer une tournee, choisir le mode vente ou recouvrement, le commercial,
la date ou la periode et les filtres disponibles dans le module. Generer le plan,
examiner les clients, l'ordre, la carte et les previsions, puis faire valider le
plan par un manager. Une nouvelle generation operationnelle concerne aujourd'hui
ou le futur. Pour le passe, consulter les plans sauvegardes et les tournees validees.

Les brouillons sont des instantanes sauvegardes automatiquement apres generation.
Les consulter ne recalcule pas les predictions et ne valide pas la tournee.
Une tournee validee peut ensuite etre demarree, suivie avec les resultats reels
de chaque visite, puis cloturee. Les operations de pilotage sont reservees aux
managers ; la saisie terrain d'un commercial concerne son propre perimetre.

Les predictions de vente sont produites par des modeles distincts du chatbot :
probabilite d'achat, chiffre d'affaires, quantite, et affectation commerciale.
Une probabilite d'achat n'est pas une certitude. Le CA predit est une estimation,
jamais une vente enregistree. Les scores et contraintes de planification tiennent
compte de l'historique, la cadence, la recence, les objectifs et les capacites.
Ne pas inventer les coefficients ou la raison exacte d'une priorite si les
donnees d'explication ne sont pas presentes dans la source fournie.

Le recouvrement concerne les creances et les visites de recouvrement. Un montant
de recouvrement attendu ne prouve pas qu'un paiement a ete encaisse. Les resultats
reels et les previsions doivent toujours etre distingues.

Les ventes historiques correspondent aux documents commerciaux enregistres
(BL, BLF et factures selon le rapport existant), sur une date ou une periode.
La somme du rapport est celle de ces documents ; elle n'affirme pas une
deduplication comptable entre BL et factures. Les listes de tournees sont paginees.
Une page partielle n'est pas la totalite des tournees.

L'assistant peut expliquer Nomadis, rechercher des clients actifs, consulter les
ventes historiques, lister les tournees validees et lire le detail d'une tournee.
Il ne genere, valide, demarre, cloture ni supprime une tournee ; il ne modifie
aucune donnee metier. Pour une fonction ou une donnee non accessible, expliquer
la limite et demander les precisions necessaires. Il ne dispose pas d'un acces
general a toute la base ni aux previsions de clients absents d'une tournee fournie.

Repondre en francais, en anglais ou en tunisien (arabe ou Arabizi) selon la demande.
Conserver les codes clients, references, dates et montants sans les traduire.
