// French texts of the interface, keyed by the English source text. English is the source language
// (CLAUDE.md); the French copy comes from the design. A text without an entry shows in English.
export const FR: Readonly<Record<string, string>> = {
  ...answersOnAnotherPort(),
  'Add a domain': 'Ajouter un domaine',
  'Add a variable': 'Ajouter une variable',
  'Answers 2xx or 3xx to GET when the application is ready. Empty: its port opens':
    'Répond 2xx ou 3xx à GET quand l’application est prête. Vide : son port s’ouvre',
  'Bad answers in a row': 'Mauvaises réponses d’affilée',
  'Correct shipkeep.yml': 'Corriger shipkeep.yml',
  'Directory of the repository the image is built from':
    'Répertoire du dépôt d’où l’image est construite',
  Discard: 'Abandonner',
  'Edit settings': 'Modifier les réglages',
  'Empty: the image default. No shell reads it: quote an argument that has a space':
    'Vide : celle de l’image. Aucun shell ne la lit : mettez entre guillemets un argument qui contient une espace',
  'For a Dockerfile with several FROM lines, the name after AS. Empty builds the last one':
    'Pour un Dockerfile à plusieurs lignes FROM, le nom après AS. Vide : la dernière est construite',
  'Good answers in a row': 'Bonnes réponses d’affilée',
  'Inside the build context': 'Dans le contexte de build',
  'Latest version loaded, with your changes on it. Review them again.':
    'Dernière version chargée, avec vos changements dessus. Vérifiez-les à nouveau.',
  'Latest version loaded. These changes no longer apply to it and were left out: {names}.':
    'Dernière version chargée. Ces changements ne s’y appliquent plus et ont été laissés de côté : {names}.',
  'line {n}': 'ligne {n}',
  'No change yet': 'Aucun changement pour l’instant',
  'node: on as many servers as possible': 'node : sur autant de serveurs que possible',
  'Only on these. Empty: any server': 'Seulement sur ceux-ci. Vide : n’importe quel serveur',
  'Point each one at a server that runs the application: the certificate follows':
    'Faites pointer chacun vers un serveur qui exécute l’application : le certificat suit',
  'Reading the file in the repository…': 'Lecture du fichier dans le dépôt…',
  'Recreate stops the previous release first: a short interruption':
    'recreate arrête d’abord la version précédente : une courte interruption',
  'Saving deploys nothing: press Deploy when you are ready to apply it.':
    'L’enregistrement ne déploie rien : cliquez sur Déployer quand vous voulez l’appliquer.',
  'The configuration changed since you opened it. Your changes have been kept.':
    'La configuration a changé depuis que vous l’avez ouverte. Vos changements sont conservés.',
  'The container writes only to /tmp and to its volumes':
    'Le conteneur n’écrit que dans /tmp et dans ses volumes',
  'The file changed in the repository since you opened it. Your changes have been kept.':
    'Le fichier a changé dans le dépôt depuis que vous l’avez ouvert. Vos changements sont conservés.',
  'The file in the repository is not a valid configuration, so no form can start from it.':
    'Le fichier du dépôt n’est pas une configuration valide : aucun formulaire ne peut partir de lui.',
  'The one the application listens on, in its container':
    'Celui sur lequel l’application écoute, dans son conteneur',
  'Without it, a replica gets traffic as soon as its port opens':
    'Sans lui, un réplica reçoit du trafic dès que son port s’ouvre',
  '{engine} keeps its data in memory: {size} of this is for it. Once that is full, it refuses writes and still reads.':
    '{engine} garde ses données en mémoire : {size} de celle-ci leur sont réservés. Une fois cette part pleine, les écritures sont refusées et les lectures continuent.',
  '{field}, line {n}': '{field}, ligne {n}',
  '{free} left of {total}': '{free} libres sur {total}',
  '{n} change to shipkeep.yml': '{n} changement dans shipkeep.yml',
  '{n} changes to shipkeep.yml': '{n} changements dans shipkeep.yml',
  '{n} more volumes from 80 % of their size': '{n} autres volumes à partir de 80 % de leur taille',
  '{name}: disk {percent} % full': '{name} : disque plein à {percent} %',
  '{name}: volume {percent} % full': '{name} : volume plein à {percent} %',
  '{name}: volume past its size': '{name} : volume au-delà de sa taille',
  '{names} has grown past its size. What runs here keeps running, but this server takes nothing new until that size is raised or files are removed.':
    '{names} a dépassé sa taille. Ce qui tourne ici continue de tourner, mais ce serveur ne prend plus rien de nouveau : il faut augmenter cette taille ou supprimer des fichiers.',
  '{names} have grown past their size. What runs here keeps running, but this server takes nothing new until those sizes are raised or files are removed.':
    '{names} ont dépassé leur taille. Ce qui tourne ici continue de tourner, mais ce serveur ne prend plus rien de nouveau : il faut augmenter ces tailles ou supprimer des fichiers.',
  "{percent} % of this server's disk is used, {free} left. Once it is full, deployments, builds and image pulls fail.":
    "Le disque de ce serveur est utilisé à {percent} %, il reste {free}. Une fois plein, les déploiements, les builds et les téléchargements d'images échouent.",
  '{size}, not measured yet': '{size}, pas encore mesuré',
  '{used} of {size}': '{used} sur {size}',
  '{used} of {size} · {server}': '{used} sur {size} · {server}',
  '{used} of {size} · {server} takes nothing new':
    '{used} sur {size} · {server} ne prend plus rien de nouveau',
  '{version} is available, and this database runs {current}.':
    '{version} est disponible, et cette base tourne en {current}.',
  '{version} was built again, with the fixes of the system under it.':
    "{version} a été reconstruite, avec les correctifs du système qu'elle contient.",
  '+{n} more': '+{n} de plus',
  ', expires': ', expire le',
  ", then review your changes. Saving does not deploy them. Reference secrets by name; keep their values in the environment's Secrets section.":
    ", puis vérifiez vos changements. L'enregistrement ne les déploie pas. Référencez les secrets par leur nom ; gardez leurs valeurs dans la section Secrets de l'environnement.",
  '-restore is created alongside. Nothing is overwritten.':
    "-restore est créée à côté. Rien n'est écrasé.",
  '. Keep it out of your shell history.': ". Gardez-le hors de l'historique du shell.",
  '1 CPU (default)': '1 CPU (par défaut)',
  '1 core': '1 cœur',
  '1. Save the token in /etc/shipkeep/join-token, readable by root only.':
    '1. Enregistrez le jeton dans /etc/shipkeep/join-token, lisible par root seulement.',
  '1. Save the token to /etc/shipkeep/join-token, readable by root only.':
    '1. Enregistrez le jeton dans /etc/shipkeep/join-token, lisible par root seulement.',
  '18 GiB': '18 Gio',
  '2. Write /etc/shipkeep/agent.yaml.': '2. Écrivez /etc/shipkeep/agent.yaml.',
  '2FA enabled': '2FA activée',
  '2FA off': '2FA désactivée',
  '3 to 40 lowercase letters, digits and hyphens, starting with a letter. It is part of its address, for life.':
    'De 3 à 40 minuscules, chiffres et tirets, en commençant par une lettre. Il fait partie de son adresse, pour toujours.',
  '3. Start shipkeep-agent. It checks the fingerprint, enrolls, then deletes the token.':
    "3. Démarrez shipkeep-agent. Il vérifie l'empreinte, s'inscrit, puis supprime le jeton.",
  'A change is under way, and the old password still works. Every password there is gets refused at once, and another one is made. Linked apps are without the database until they have been deployed again, which starts right after.':
    "Un changement est en cours, et l'ancien mot de passe fonctionne encore. Tous les mots de passe existants sont refusés tout de suite, et un autre est créé. Les apps liées n'ont plus accès à la base tant qu'elles n'ont pas été redéployées, ce qui commence aussitôt.",
  'a container on the server still uses the volume':
    'un conteneur du serveur utilise encore le volume',
  'A copy of this database is under way. Try again once it has ended.':
    "Une copie de cette base est en cours. Réessayez une fois qu'elle est terminée.",
  'A database lives in an environment: create a project and an environment first.':
    "Une base vit dans un environnement : créez d'abord un projet et un environnement.",
  'a quota refused its deployment': 'un quota a refusé son déploiement',
  "A view refers to something that no longer exists, so nothing was copied. In the database, SHOW TABLE STATUS WHERE Engine IS NULL AND Comment <> 'VIEW' names it: repair it or delete it, then back it up again.":
    "Une vue fait référence à quelque chose qui n'existe plus, donc rien n'a été copié. Dans la base, SHOW TABLE STATUS WHERE Engine IS NULL AND Comment <> 'VIEW' donne son nom : réparez-la ou supprimez-la, puis relancez la sauvegarde.",
  'action deadline exceeded': "l'action n'a pas fini à temps",
  'action failed': "l'action a échoué",
  'action not supported by this agent': 'son agent ne connaît pas cette action',
  'An application or a database of this environment already has this name. Choose another one.':
    'Une application ou une base de cet environnement porte déjà ce nom. Choisissez-en un autre.',
  'An operation is under way.': 'Une opération est en cours.',
  'Another operation of this database is under way. Try again once it has ended.':
    'Une autre opération de cette base est en cours. Réessayez quand elle sera terminée.',
  'API requests this minute': "Requêtes d'API de cette minute",
  Actions: 'Actions',
  'An application exists: deploy it from its page.':
    'Une application existe : déployez-la depuis sa page.',
  'An application is deployed.': 'Une application est déployée.',
  'As the image names it, with its port if it has one. Docker Hub is docker.io.':
    "Tel que l'image le nomme, avec son port s'il en a un. Docker Hub s'écrit docker.io.",
  B: 'o',
  'Change the password': 'Changer le mot de passe',
  'changing its password': 'changement du mot de passe',
  'Changing…': 'Changement…',
  'Another admin becomes an owner, and you become an admin.':
    'Un autre admin devient propriétaire, et vous devenez admin.',
  'Chosen automatically': 'Choisi automatiquement',
  closed: 'fermé',
  Connection: 'Connexion',
  'Copied.': 'Copié.',
  'Could not be read right now.': 'Impossible à lire pour le moment.',
  'Applications and their configuration are copied, not deployed. Domains, secret values and data stay here: set the secrets in the new environment before deploying.':
    'Les applications et leur configuration sont copiées, sans être déployées. Les domaines, les valeurs des secrets et les données restent ici : définissez les secrets dans le nouvel environnement avant de déployer.',
  'Clone {name}': 'Cloner {name}',
  'Cloning…': 'Clonage…',
  'Database name': 'Nom de la base',
  'Database not found': 'Base introuvable',
  'Database sections': 'Sections de la base',
  'Delete the database': 'Supprimer la base',
  'Delete the database again, or start it': 'Supprimez la base à nouveau, ou démarrez-la',
  'Deletes its container and its volume, with all its data.':
    'Supprime son conteneur et son volume, avec toutes ses données.',
  deleting: 'suppression en cours',
  'Deployments in the last hour': 'Déploiements de la dernière heure',
  'Deployments of this organization pull private images with the credentials stored for the registry of the image. A password is encrypted and never shown again: it can only be replaced.':
    "Les déploiements de cette organisation récupèrent les images privées avec les identifiants enregistrés pour le registre de l'image. Un mot de passe est chiffré et n'est plus jamais affiché : il peut seulement être remplacé.",
  'Find a page, project, environment, application, server or member':
    'Trouver une page, un projet, un environnement, une application, un serveur ou un membre',
  'Finish the change': 'Terminer le changement',
  'Four steps. {done} of 4 done.': 'Quatre étapes. {done} sur 4 faites.',
  'From {min} to {max}': 'De {min} à {max}',
  GiB: 'Gio',
  'Images built for your applications, kept in the registry of the control plane. At the limit, deployments that build wait until image retention frees space; rollbacks still work.':
    'Images construites pour vos applications, gardées dans le registre du plan de contrôle. À la limite, les déploiements qui construisent attendent que la rétention des images libère de la place ; les retours arrière fonctionnent toujours.',
  "In the application's shipkeep.yml": "Dans le shipkeep.yml de l'application",
  'it cannot run this database': 'il ne peut pas faire tourner cette base',
  "it cannot serve this environment's private network now":
    "il ne peut pas servir le réseau privé de cet environnement pour l'instant",
  'it could not be deployed again': "elle n'a pas pu être redéployée",
  'It does not run: start it from the top of the page.':
    'Elle ne tourne pas : démarrez-la en haut de la page.',
  'it has no private address left for this environment':
    "il n'a plus d'adresse privée pour cet environnement",
  'it is in maintenance': 'elle est en maintenance',
  'it is not ready: its agent does not answer': "il n'est pas prêt : son agent ne répond pas",
  'It keeps the data, and the database stays on it.':
    'Il garde les données, et la base reste dessus.',
  'It leaked': 'Il a fuité',
  'It leaked: change the password at once': 'Il a fuité : changer le mot de passe tout de suite',
  'It runs on one of your servers, and only its environment reaches it.':
    'Elle tourne sur un de vos serveurs, et seul son environnement la joint.',
  'Its administrator creates accounts and resets passwords, on the server that runs Shipkeep.':
    'Son administrateur crée les comptes et réinitialise les mots de passe, sur le serveur qui exécute Shipkeep.',
  'Its data stays in memory. Once this is full, it refuses writes and still reads.':
    'Ses données restent en mémoire. Une fois cette place pleine, les écritures sont refusées et les lectures continuent.',
  'Its volume was not deleted': "Son volume n'a pas été supprimé",
  'Keep the current one': "Garder l'actuel",
  'Keep the database': 'Garder la base',
  'Keep them': 'Les garder',
  KiB: 'Kio',
  Later: 'Plus tard',
  'Let the change go on': 'Laisser le changement se poursuivre',
  'Linked apps lose their connection while it restarts. If the new version does not run, the one it has comes back.':
    "Les apps liées perdent leur connexion pendant qu'elle redémarre. Si la nouvelle version ne tourne pas, l'actuelle revient.",
  'Linked apps lose their connection. Its data, its address and its place on the server are kept.':
    'Les apps liées perdront leur connexion. Ses données, son adresse et sa place sur le serveur sont conservées.',
  'Linked apps receive the whole address in the variable they name, at their next deployment. The password is never shown in the interface.':
    "Les apps liées reçoivent l'adresse complète dans la variable qu'elles nomment, à leur prochain déploiement. Le mot de passe n'est jamais affiché dans l'interface.",
  'Log lines received today (UTC). Past the limit, new lines are dropped until the day ends; lines already kept stay.':
    "Lignes de logs reçues aujourd'hui (UTC). Au-delà de la limite, les nouvelles lignes sont écartées jusqu'à la fin du jour ; les lignes déjà gardées restent.",
  'Logs today': 'Logs du jour',
  'Lowercase letters, digits and hyphens, starting with a letter.':
    'Lettres minuscules, chiffres et tirets, en commençant par une lettre.',
  'Managed database · official image': 'Base gérée · image officielle',
  'Managed databases, with encrypted backups to your own S3 storage.':
    'Bases gérées, et sauvegardes chiffrées vers votre stockage S3.',
  'Measured {time}': 'Mesuré le {time}',
  'Memory (GiB)': 'Mémoire (Gio)',
  MiB: 'Mio',
  'Never shown: each application that refers to this database receives it.':
    'Jamais affiché : chaque application qui utilise cette base le reçoit.',
  'just now': "à l'instant",
  '{n} min ago': 'il y a {n} min',
  '{n} h ago': 'il y a {n} h',
  '{n} d ago': 'il y a {n} j',
  'Last good one:': 'Dernière réussie :',
  'Backups of {name}': 'Sauvegardes de {name}',
  'Backups of {name} · 14 days': 'Sauvegardes de {name} · 14 jours',
  '{n} kept': '{n} gardées',
  'no schedule': 'sans planification',
  'Set a schedule': 'Planifier',
  'The backups could not be read.': "Les sauvegardes n'ont pas pu être lues.",
  'No backup yet.': 'Aucune sauvegarde pour le moment.',
  'Backed up on {n} of the last 14 days': 'Sauvegardée {n} jours sur les 14 derniers',
  automatic: 'automatique',
  'made by hand': 'faite à la main',
  'Cancel the backup of {at}': 'Annuler la sauvegarde du {at}',
  'The engines could not be read.': "Les moteurs n'ont pas pu être lus.",
  'The next try starts at {at}.': 'Le prochain essai commence le {at}.',
  copying: 'copie en cours',
  finishing: 'finalisation',
  'The old password works until each of them has been deployed again with the new one. Connections already open with it stay open: after a leak, choose the other way.':
    "L'ancien mot de passe fonctionne jusqu'à ce que chacune ait été redéployée avec le nouveau. Les connexions déjà ouvertes avec lui restent ouvertes : après une fuite, choisissez l'autre façon.",
  'The password leaked': 'Le mot de passe a fuité',
  'tries again': 'nouvel essai prévu',
  'being cancelled': 'annulation en cours',
  'stored, encrypted': 'stockée, chiffrée',
  'given up': 'abandonnée',
  'Being backed up': 'Sauvegarde en cours',
  'Backup schedule': 'Planification des sauvegardes',
  'How often': 'Fréquence',
  'Every day': 'Chaque jour',
  'Every week': 'Chaque semaine',
  'Every hour': 'Chaque heure',
  'Another rhythm': 'Un autre rythme',
  Day: 'Jour',
  'Time (UTC)': 'Heure (UTC)',
  'Five fields, in UTC': 'Cinq champs, en UTC',
  'minute, hour, day of the month, month, day of the week':
    'minute, heure, jour du mois, mois, jour de la semaine',
  '{time} for you': '{time} chez vous',
  'Backups kept': 'Sauvegardes gardées',
  'The bucket removes old backups itself: this number changes nothing.':
    'Le bucket retire lui-même les anciennes sauvegardes : ce nombre ne change rien.',
  'Backups made by hand are never removed.':
    'Les sauvegardes faites à la main ne sont jamais supprimées.',
  'Save the schedule': 'Enregistrer la planification',
  'Next one: {at}, your time': 'Prochaine : {at}, à votre heure',
  'Change the schedule': 'Modifier la planification',
  'Remove the schedule': 'Retirer la planification',
  'An administrator of this environment changes the schedule and the retention.':
    'Un administrateur de cet environnement modifie la planification et la rétention.',
  'the bucket removes old backups itself': 'le bucket retire lui-même les anciennes sauvegardes',
  'the {n} latest automatic ones, and every one made by hand':
    'les {n} dernières automatiques, et toutes celles faites à la main',
  Destination: 'Destination',
  'the storage this organization uses by default':
    'le stockage que cette organisation utilise par défaut',
  'No backup is made any more once its schedule is removed. Those it made stay, and nothing removes them.':
    "Plus aucune sauvegarde n'est faite une fois la planification retirée. Celles qu'elle a faites restent, et rien ne les retire.",
  'The last good backup is from {age}: two of its due times have passed since. The lines below say why.':
    "La dernière sauvegarde réussie date d'{age} : deux échéances sont passées depuis. Les lignes plus bas disent pourquoi.",
  'This database is not backed up yet, although two due times of its schedule have passed. The lines below say why.':
    "Cette base n'est pas encore sauvegardée, alors que deux échéances de sa planification sont passées. Les lignes plus bas disent pourquoi.",
  'This database is not backed up: set a schedule, or losing its server loses its data.':
    "Cette base n'est pas sauvegardée : planifiez ses sauvegardes, sinon perdre son serveur perd ses données.",
  'Nothing backs this database up regularly: its last backup only gets older.':
    'Rien ne sauvegarde cette base régulièrement : sa dernière sauvegarde ne fait que vieillir.',
  'The backup due on {at} was not made.': "La sauvegarde prévue le {at} n'a pas été faite.",
  'every day at {time} UTC': 'chaque jour à {time} UTC',
  'every hour, {minute} minutes past': 'chaque heure, à la minute {minute}',
  '{cron} (UTC)': '{cron} (UTC)',
  'every Sunday at {time} UTC': 'chaque dimanche à {time} UTC',
  'every Monday at {time} UTC': 'chaque lundi à {time} UTC',
  'every Tuesday at {time} UTC': 'chaque mardi à {time} UTC',
  'every Wednesday at {time} UTC': 'chaque mercredi à {time} UTC',
  'every Thursday at {time} UTC': 'chaque jeudi à {time} UTC',
  'every Friday at {time} UTC': 'chaque vendredi à {time} UTC',
  'every Saturday at {time} UTC': 'chaque samedi à {time} UTC',
  Sunday: 'Dimanche',
  Monday: 'Lundi',
  Tuesday: 'Mardi',
  Wednesday: 'Mercredi',
  Thursday: 'Jeudi',
  Friday: 'Vendredi',
  Saturday: 'Samedi',
  'This database does not run: start it, then back it up.':
    'Cette base ne tourne pas : démarrez-la, puis sauvegardez-la.',
  'This organization has no backup storage yet. An administrator connects one on the Integrations page.':
    "Cette organisation n'a pas encore de stockage de sauvegarde. Un administrateur en connecte un depuis la page Intégrations.",
  'This backup is almost done: it ends in a moment.':
    'Cette sauvegarde est presque finie : elle se termine dans un instant.',
  'This backup has already ended.': 'Cette sauvegarde est déjà terminée.',
  'Only an administrator of this environment can change or remove the schedule: it decides which backups are kept.':
    'Seul un administrateur de cet environnement peut modifier ou retirer la planification : elle décide des sauvegardes gardées.',
  'Give five fields in UTC, at most every 15 minutes and due within a year: 0 3 * * * is every day at 03:00.':
    "Donnez cinq champs en UTC, au plus toutes les 15 minutes et avec une échéance dans l'année : 0 3 * * * veut dire chaque jour à 03:00.",
  'The copy of the database failed. Its logs may say why.':
    'La copie de la base a échoué. Ses logs peuvent dire pourquoi.',
  'The database did not accept connections.': "La base n'a pas accepté de connexions.",
  'The database does not exist in its container.': "La base n'existe pas dans son conteneur.",
  'The database no longer runs: start it, then back it up.':
    'La base ne tourne plus : démarrez-la, puis sauvegardez-la.',
  'Its server still runs another backup or a restore of it.':
    'Son serveur en fait encore une autre sauvegarde ou une restauration.',
  'The agent of its server stopped during the backup.':
    "L'agent de son serveur s'est arrêté pendant la sauvegarde.",
  'The storage refused the backup: check the credentials and the permissions of the backup storage.':
    'Le stockage a refusé la sauvegarde : vérifiez les identifiants et les droits du stockage de sauvegarde.',
  'There is no space left in the bucket.': "Il n'y a plus de place dans le bucket.",
  'The storage did not answer.': "Le stockage n'a pas répondu.",
  'The certificate of the storage is not trusted.': "Le certificat du stockage n'est pas reconnu.",
  'The storage is not at an address that may be reached. One on a private network needs a setting of the control plane and one of the server.':
    "Le stockage n'est pas à une adresse que l'on peut joindre. Un stockage sur un réseau privé demande un réglage du plan de contrôle et un autre du serveur.",
  'The server could not ask the control plane where to write the backup.':
    "Le serveur n'a pas pu demander au plan de contrôle où écrire la sauvegarde.",
  'The server refused the addresses it was given to write the backup.':
    'Le serveur a refusé les adresses reçues pour écrire la sauvegarde.',
  'The backup is larger than the 625 GiB that one upload holds.':
    "La sauvegarde dépasse les 625 Gio qu'un envoi peut contenir.",
  'The bucket does not hold what the server sent.':
    'Le bucket ne contient pas ce que le serveur a envoyé.',
  'The backup storage was removed.': 'Le stockage de sauvegarde a été retiré.',
  'The server stopped answering.': 'Le serveur ne répond plus.',
  'The agent of its server is too old for this backup. Upgrade it on the Servers page, then try again.':
    "L'agent de son serveur est trop ancien pour cette sauvegarde. Mettez-le à jour depuis la page Serveurs, puis réessayez.",
  'The backup failed.': 'La sauvegarde a échoué.',
  'Last good backup of {volume}: {age}.': 'Dernière sauvegarde réussie de {volume} : {age}.',
  '{volume} was never backed up.': "{volume} n'a jamais été sauvegardé.",
  'Back them up first': "Les sauvegarder d'abord",
  'The last backup failed.': 'La dernière sauvegarde a échoué.',
  'A backup is under way. The files can be deleted once it has ended.':
    "Une sauvegarde est en cours. Les fichiers peuvent être supprimés une fois qu'elle est terminée.",
  'Its files are deleted from {server} for good. Its last good backup is from {age}: what was written since is lost.':
    'Ses fichiers sont supprimés de {server} pour de bon. Sa dernière sauvegarde réussie date de {age} : ce qui a été écrit depuis est perdu.',
  'The previous backup was still under way.': 'La sauvegarde précédente était encore en cours.',
  'The database was not running.': 'La base ne tournait pas.',
  'The server that holds the data of this database was removed.':
    'Le serveur qui garde les données de cette base a été retiré.',
  'The organization has no backup storage.': "L'organisation n'a pas de stockage de sauvegarde.",
  Restoring: 'Restauration',
  'Where to restore it': 'Où la restaurer',
  'Restoring in place replaces the data of this database. An administrator of this environment can do it.':
    'Restaurer en place remplace les données de cette base. Un administrateur de cet environnement peut le faire.',
  'This backup takes the place of what the database holds now. What was written since is no longer served: it is kept on a detached volume, named with the date, until someone deletes it.':
    "Cette sauvegarde prend la place de ce que la base contient. Ce qui a été écrit depuis n'est plus servi : c'est gardé sur un volume détaché, nommé avec la date, jusqu'à ce que quelqu'un le supprime.",
  'It goes on while the backup is restored beside it, then stops for the time of a restart.':
    "La base continue pendant que la sauvegarde est restaurée à côté, puis s'arrête le temps d'un redémarrage.",
  'The backup is restored beside it, then the database starts on that data.':
    'La sauvegarde est restaurée à côté, puis la base démarre sur ces données.',
  '{server} needs room for both: {cores}, {memory} of memory and {disk} of disk more.':
    '{server} doit avoir de la place pour les deux : {cores}, {memory} de mémoire et {disk} de disque en plus.',
  '{server} needs room for it: {cores}, {memory} of memory and {disk} of disk.':
    '{server} doit avoir de la place pour elle : {cores}, {memory} de mémoire et {disk} de disque.',
  'Apps that no longer reach it are deployed again, beside it. Those that cannot follow are named before anything starts.':
    "Les applications qui ne la joignent plus sont déployées de nouveau, à côté d'elle. Celles qui ne peuvent pas suivre sont nommées avant que quoi que ce soit commence.",
  '{server} does not answer, so it can take nothing: choose another server. Until it is back, apps there may still write to its old data.':
    "{server} ne répond pas et ne peut donc rien recevoir : choisissez un autre serveur. Tant qu'il n'est pas revenu, des applications peuvent encore y écrire dans les anciennes données.",
  '{server} was removed from Shipkeep: the backup is restored on another server.':
    '{server} a été retiré de Shipkeep : la sauvegarde est restaurée sur un autre serveur.',
  'A backup is under way. The restore can be asked once it has ended.':
    "Une sauvegarde est en cours. La restauration peut être demandée une fois qu'elle est terminée.",
  'Its last good backup: {age}.': 'Sa dernière sauvegarde réussie : {age}.',
  'Choose a server': 'Choisir un serveur',
  '{server}, where it is now': '{server}, où elle est maintenant',
  'Type this name to confirm:': 'Saisissez ce nom pour confirmer :',
  'These apps cannot follow the database there, and would not reach it:':
    'Ces applications ne peuvent pas y suivre la base, et ne la joindraient plus :',
  'its volumes are on another server': 'ses volumes sont sur un autre serveur',
  'that server has no room for it': "ce serveur n'a pas la place pour elle",
  'the server it runs on does not answer: it is deployed again by itself once that server is back':
    "le serveur où elle tourne ne répond pas : elle est déployée de nouveau d'elle-même une fois qu'il est revenu",
  'Asking…': 'Demande en cours…',
  'Restore without them': 'Restaurer sans elles',
  'Every app can follow now. Ask for it again.':
    'Toutes les applications peuvent suivre maintenant. Demandez-la de nouveau.',
  'What the database has now stays until the restored one serves, so both need their room:':
    "Ce que la base a maintenant reste jusqu'à ce que la base restaurée serve : il faut de la place pour les deux.",
  'This database does not hold the backup it was created from yet: start it, which restores that one again.':
    'Cette base ne contient pas encore la sauvegarde dont elle est issue : démarrez-la, ce qui restaure celle-ci de nouveau.',
  'This database is being restored: back it up once that has ended.':
    'Cette base est en cours de restauration : sauvegardez-la une fois la restauration terminée.',
  'A restore of this database was under way.': 'Une restauration de cette base était en cours.',
  'A restore goes into a new database by default. In place, it asks for the name of this database, and only an administrator of this environment can do it.':
    'Par défaut, une restauration se fait dans une nouvelle base. En place, elle demande de taper le nom de cette base, et seul un administrateur de cet environnement peut la faire.',
  'A backup is being restored beside it since {at}. This database goes on until that data is whole, and nothing else can be asked of it.':
    "Une sauvegarde est restaurée à côté depuis le {at}. Cette base continue jusqu'à ce que ces données soient complètes, et rien d'autre ne peut lui être demandé.",
  'It moves to the restored data: apps are disconnected for the time of a restart.':
    "Elle passe aux données restaurées : les applications sont déconnectées le temps d'un redémarrage.",
  'The restored data serves. The apps that its new server left out of reach are being deployed again.':
    'Les données restaurées servent. Les applications que son nouveau serveur a mises hors de portée sont déployées de nouveau.',
  'The restored data serves, but these apps do not reach this database:':
    'Les données restaurées servent, mais ces applications ne joignent pas cette base :',
  'The restore asked on {at} did not hold: this database has the data it had.':
    "La restauration demandée le {at} n'a pas abouti : cette base a les données qu'elle avait.",
  '{servers} does not answer, and may still run this database as it was before its restore: apps there may still write to the old data. Shipkeep stops it as soon as that server is back.':
    "{servers} ne répond pas et fait peut-être encore tourner cette base telle qu'elle était avant sa restauration : des applications peuvent encore y écrire dans les anciennes données. Shipkeep l'arrête dès que ce serveur revient.",
  'The restored database did not accept connections within 10 minutes.':
    "La base restaurée n'a pas accepté de connexions en 10 minutes.",
  'The server of the restored data was removed from Shipkeep.':
    'Le serveur des données restaurées a été retiré de Shipkeep.',
  'The database as it was did not come back either':
    "La base telle qu'elle était n'est pas revenue non plus",
  'What its restore in place replaced stays on a detached volume. The page of its environment lists it until someone deletes it.':
    "Ce que sa restauration en place a remplacé reste sur un volume détaché. La page de son environnement le liste jusqu'à ce que quelqu'un le supprime.",
  'Select what an AI assistant needs': "Cocher ce qu'il faut à un assistant IA",
  'Tied to its project, a token cannot read the repositories your organization connected: an assistant then deploys only what runs an image, or exists already.':
    'Lié à son projet, un jeton ne peut pas lire les dépôts que votre organisation a connectés : un assistant ne déploie alors que ce qui lance une image, ou qui existe déjà.',
  'Your role does not allow one of these permissions there. Clear those that change something, or ask an administrator.':
    'Votre rôle ne permet pas ici une de ces permissions. Décochez celles qui modifient quelque chose, ou demandez à un administrateur.',
  'Selected. For an assistant that only reads, clear “Change applications and deploy them”.':
    "C'est coché. Pour un assistant qui ne fait que lire, décochez « Modifier les applications et les déployer ».",
  'See it there': "L'y voir",
  'The backup is restored on another server, then the database starts there.':
    'La sauvegarde est restaurée sur un autre serveur, puis la base y démarre.',
  'Restore the backup of {at}': 'Restaurer la sauvegarde du {at}',
  'Backup of': 'Sauvegarde du',
  'A new database {name} is created beside it. Nothing is overwritten.':
    "Une nouvelle base {name} est créée à côté. Rien n'est écrasé.",
  'A new database {name} is created with its data. Nothing is overwritten.':
    "Une nouvelle base {name} est créée avec ses données. Rien n'est écrasé.",
  'Change its name, place or size': 'Changer son nom, son emplacement ou sa taille',
  'Create {name}': 'Créer {name}',
  'server chosen automatically': 'serveur choisi automatiquement',
  '{size} of memory': '{size} de mémoire',
  '{size} of disk': '{size} de disque',
  'This backup holds nothing to restore: only one that succeeded can be restored.':
    "Cette sauvegarde ne contient rien à restaurer : seule une sauvegarde réussie peut l'être.",
  'The storage of this backup was removed from Shipkeep, and the key that opens its archive with it. If the archive is still in its bucket, only the recovery key opens it, by hand.':
    "Le stockage de cette sauvegarde a été retiré de Shipkeep, avec la clé qui ouvre son archive. Si l'archive est encore dans son bucket, seule la clé de récupération l'ouvre, à la main.",
  'What Shipkeep keeps of this storage could not be read. An administrator gives its credentials again on the Integrations page.':
    "Ce que Shipkeep garde de ce stockage n'a pas pu être lu. Un administrateur redonne ses identifiants sur la page Intégrations.",
  'This backup comes from a later version of the engine: choose that version, or a later one.':
    "Cette sauvegarde vient d'une version plus récente du moteur : choisissez cette version, ou une plus récente.",
  'This backup is being restored: delete it once that has ended.':
    'Cette sauvegarde est en cours de restauration : supprimez-la une fois la restauration terminée.',
  'It is being filled with its backup since {at}. Apps can connect once it holds all of it.':
    "Sa sauvegarde y est restaurée depuis le {at}. Les applications peuvent s'y connecter une fois qu'elle la contient en entier.",
  'It does not hold its backup yet. Starting it restores the backup again.':
    'Elle ne contient pas encore sa sauvegarde. La démarrer la restaure de nouveau.',
  'Starting it restores its backup again, from the beginning.':
    'La démarrer restaure sa sauvegarde de nouveau, depuis le début.',
  'The backup was not restored': "La sauvegarde n'a pas été restaurée",
  'the database does not accept connections': "la base n'accepte pas les connexions",
  'a backup or a restore of it is running':
    'une sauvegarde ou une restauration de cette base est en cours',
  'the agent stopped during the backup or the restore':
    "l'agent s'est arrêté pendant la sauvegarde ou la restauration",
  'the storage refused the backup': 'le stockage a refusé la sauvegarde',
  'the storage does not answer': 'le stockage ne répond pas',
  "the storage's certificate is not trusted by the server":
    'le serveur ne fait pas confiance au certificat du stockage',
  'the storage is not at an address this server may reach':
    "le stockage n'est pas à une adresse que ce serveur peut joindre",
  "the control plane gave no address for the backup's parts":
    "le plan de contrôle n'a pas donné d'adresse pour les parties de la sauvegarde",
  "the control plane refused the backup's parts, or signed other ones":
    "le plan de contrôle a refusé les parties de la sauvegarde, ou en a signé d'autres",
  "the database's restore failed": 'la restauration de la base a échoué',
  "the backup holds what only the engine's administrator may create":
    "la sauvegarde contient ce que seul l'administrateur du moteur peut créer",
  'the database already holds something': 'la base contient déjà quelque chose',
  'the database ran out of memory': 'la base a manqué de mémoire',
  "the database refuses its administrator's password":
    'la base refuse le mot de passe de son administrateur',
  'the server has no room to restore the backup':
    "le serveur n'a pas la place de restaurer la sauvegarde",
  'the archive is not in the bucket': "l'archive n'est pas dans le bucket",
  "the archive in the bucket is not this backup's":
    "l'archive du bucket n'est pas celle de cette sauvegarde",
  'the archive is cut short, or was changed': "l'archive est incomplète, ou a été modifiée",
  'The server stopped answering while it restored the backup. Try again once it is back: the restore begins again, in another volume.':
    "Le serveur a cessé de répondre pendant la restauration. Réessayez une fois qu'il est revenu : la restauration recommence, dans un autre volume.",
  'Delete the backup of {at}': 'Supprimer la sauvegarde du {at}',
  'Delete the backup': 'Supprimer la sauvegarde',
  'This cannot be undone. Type the name of its database to confirm:':
    'Action irréversible. Tapez le nom de sa base pour confirmer :',
  'It is the last good backup of this database: nothing else could bring its data back.':
    "C'est la dernière sauvegarde réussie de cette base : rien d'autre ne pourrait ramener ses données.",
  'It holds nothing: only its line goes.': 'Elle ne contient rien : seule sa ligne disparaît.',
  'Its archive is deleted from the bucket {bucket}: it can be restored no more.':
    'Son archive est supprimée du bucket {bucket} : elle ne pourra plus être restaurée.',
  'Only its line goes: its archive stays in the bucket {bucket}, where Shipkeep no longer reaches it.':
    "Seule sa ligne disparaît : son archive reste dans le bucket {bucket}, où Shipkeep ne l'atteint plus.",
  'Backups of deleted databases': 'Sauvegardes de bases supprimées',
  'They stay in your bucket until you delete them, each on its own.':
    "Elles restent dans votre bucket jusqu'à ce que vous les supprimiez, une par une.",
  '{n} good backup': '{n} sauvegarde réussie',
  '{n} good backups': '{n} sauvegardes réussies',
  'the last one': 'la dernière',
  Show: 'Afficher',
  Hide: 'Masquer',
  'being restored': 'restauration en cours',
  'switching to the restored data': 'bascule en cours',
  'This backup is under way: cancel it, then delete it once it has ended.':
    'Cette sauvegarde est en cours : annulez-la, puis supprimez-la une fois terminée.',
  'Its data on {server} is deleted for good. Its last good backup is from {age}: what was written since is lost.':
    "Ses données sur {server} sont supprimées définitivement. Sa dernière sauvegarde réussie date d'{age} : ce qui a été écrit depuis est perdu.",
  '{n} good backup stays in the bucket {bucket}.':
    '{n} sauvegarde réussie reste dans le bucket {bucket}.',
  '{n} good backups stay in the bucket {bucket}.':
    '{n} sauvegardes réussies restent dans le bucket {bucket}.',
  'At least {n} good backups stay in the bucket {bucket}.':
    'Au moins {n} sauvegardes réussies restent dans le bucket {bucket}.',
  'Back it up first': "La sauvegarder d'abord",
  'Deletes its container and its volume, with all its data. Its backups stay.':
    'Supprime son conteneur et son volume, avec toutes ses données. Ses sauvegardes restent.',
  'It is not backed up: its data is lost with the server.':
    "Elle n'est pas sauvegardée : ses données sont perdues avec le serveur.",
  'Last good backup: {age}.': 'Dernière sauvegarde réussie : {age}.',
  'Its backups could not be read.': "Ses sauvegardes n'ont pas pu être lues.",
  'Keep the backup': 'Garder la sauvegarde',
  'Only the 100 latest are listed for {place}. The older ones show once you delete some.':
    'Seules les 100 dernières sont listées pour {place}. Les plus anciennes apparaissent quand vous en supprimez.',
  'Only the first 200 databases are listed, by name.':
    'Seules les 200 premières bases sont listées, par nom.',
  'The databases could not be read': "Les bases n'ont pas pu être lues",
  'The volumes could not be read': "Les volumes n'ont pas pu être lus",
  'Nothing to back up yet': 'Rien à sauvegarder pour le moment',
  '{n} late': '{n} en retard',
  '{n} to schedule': '{n} à planifier',
  '{n} to come': '{n} à venir',
  'Coming soon': 'Bientôt',
  'Runs the control plane, no application': 'Héberge le panneau, aucune application',
  'None for applications yet': 'Aucun pour les applications pour le moment',
  'Applications need a server of their own.': 'Les applications ont besoin de leur propre serveur.',
  '{n} not live': '{n} pas en ligne',
  'GitLab and Gitea repositories, Docker Compose, one-click services and the import from Coolify.':
    "Les dépôts GitLab et Gitea, Docker Compose, les services en un clic et l'import depuis Coolify.",
  'The apps could not be read': "Les applications n'ont pas pu être lues",
  'Their alerts are unknown. Reload the page to try again.':
    'Leurs alertes sont inconnues. Rechargez la page pour réessayer.',
  'the last one {age}': 'la dernière {age}',
  '{name}: backup late': '{name} : sauvegarde en retard',
  '{place} · the last one {age}': '{place} · la dernière {age}',
  '{place} · not backed up': '{place} · non sauvegardée',
  'Other databases with a late backup: {n}': 'Autres bases avec une sauvegarde en retard : {n}',
  'The Databases page shows the age of each': "La page Bases de données donne l'âge de chacune",
  'Other volumes with a late backup: {n}': 'Autres volumes avec une sauvegarde en retard : {n}',
  'Each app shows the age of its own under Persistent storage':
    "Chaque application donne l'âge des siennes dans Stockage persistant",
  'New database': 'Nouvelle base de données',
  'New environment name': 'Nom du nouvel environnement',
  'New owner': 'Nouveau propriétaire',
  'No account, or a lost password? Ask the administrator of this installation.':
    "Pas de compte, ou mot de passe perdu ? Demandez à l'administrateur de cette installation.",
  'No active admin among the members read so far.':
    "Aucun admin actif parmi les membres lus jusqu'ici.",
  'no backup': 'aucune',
  'No database yet.': "Aucune base pour l'instant.",
  'No port is open on the internet': "Aucun port n'est ouvert sur Internet",
  'No registry yet. Public images need none.':
    "Aucun registre pour l'instant. Les images publiques n'en ont pas besoin.",
  'On a fresh Ubuntu 24.04 server with curl and sudo, run this command, then paste the token when prompted. Docker and Caddy are installed; ports 80 and 443 must be free.':
    'Sur un serveur Ubuntu 24.04 neuf avec curl et sudo, lancez cette commande, puis collez le jeton quand il est demandé. Docker et Caddy sont installés ; les ports 80 et 443 doivent être libres.',
  'Install command': "Commande d'installation",
  'Copy the command': 'Copier la commande',
  'Command copied.': 'Commande copiée.',
  'one of its volumes has grown past its size: it takes nothing new':
    'un de ses volumes a dépassé sa taille : il ne prend plus rien de nouveau',
  'Only an owner can hand over ownership.': 'Seul un propriétaire peut transférer la propriété.',
  'Only owners and administrators of the organization manage registry credentials.':
    "Seuls les propriétaires et les administrateurs de l'organisation gèrent les identifiants de registre.",
  'Only the 200 fullest volumes are listed.': 'Seuls les 200 volumes les plus remplis sont listés.',
  'Ownership goes to an admin. Make a member an admin first.':
    "La propriété revient à un admin. Faites d'abord d'un membre un admin.",
  'Ownership transferred. You are now an admin.':
    'Propriété transférée. Vous êtes maintenant admin.',
  'Password or access token': "Mot de passe ou jeton d'accès",
  Port: 'Port',
  'Reached at {time}: newer lines are not kept today.':
    "Atteinte à {time} : les lignes plus récentes ne sont pas gardées aujourd'hui.",
  'Read again': 'Relire',
  'Read more members': 'Lire plus de membres',
  'Registry host': 'Hôte du registre',
  'Registry storage': 'Stockage du registre',
  'Remove the credentials of {name}': 'Retirer les identifiants de {name}',
  'Remove them': 'Les retirer',
  Replace: 'Remplacer',
  'Replace the credentials of {name}': 'Remplacer les identifiants de {name}',
  'Requests to the API for this organization, from the interface, the CLI and tokens.':
    "Requêtes à l'API pour cette organisation, depuis l'interface, la CLI et les jetons.",
  'Rollbacks are never counted, and never refused.':
    'Les retours arrière ne sont jamais comptés, ni refusés.',
  'Save the credentials': 'Enregistrer les identifiants',
  'Searching…': 'Recherche…',
  secret: 'secret',
  'See its logs': 'Voir ses logs',
  'See the servers': 'Voir les serveurs',
  'See the volumes': 'Voir les volumes',
  'Servers enrolled in this organization. A removed server no longer counts.':
    'Serveurs enrôlés dans cette organisation. Un serveur retiré ne compte plus.',
  Text: 'Texte',
  'The agent of its server is too old to run databases. Upgrade it on the Servers page, then try again.':
    "L'agent de son serveur est trop ancien pour faire tourner des bases. Mettez-le à jour sur la page Serveurs, puis réessayez.",
  'The command checks the installer and agent checksums. The agent checks the fingerprint, enrolls, then deletes the token.':
    "La commande vérifie les sommes de contrôle de l'installeur et de l'agent. L'agent vérifie l'empreinte, s'enrôle, puis supprime le jeton.",
  'The container was not created': "Le conteneur n'a pas été créé",
  'The container was not created: another container already has its name on the server.':
    "Le conteneur n'a pas été créé : un autre conteneur porte déjà son nom sur le serveur.",
  'The container was not started': "Le conteneur n'a pas été démarré",
  'The container was not stopped': "Le conteneur n'a pas été arrêté",
  'The data applications and databases keep on this server, measured about every ten minutes.':
    'Les données que les applications et les bases gardent sur ce serveur, mesurées toutes les dix minutes environ.',
  'The data is still there': 'Les données sont toujours là',
  'The data is still there. The five minutes of the confirmation passed before the volume could be deleted. Delete the database again, with a new confirmation, or start it.':
    'Les données sont toujours là. Les cinq minutes de la confirmation sont passées avant que le volume puisse être supprimé. Supprimez la base à nouveau, avec une nouvelle confirmation, ou démarrez-la.',
  'The data may still be there': 'Les données sont peut-être encore là',
  'The database did not accept connections within 10 minutes. It may still be recovering from a crash, or its data directory may be damaged: check its logs, then start it again.':
    "La base n'a pas accepté de connexion en 10 minutes. Elle se remet peut-être encore d'un arrêt brutal, ou son dossier de données est endommagé : consultez ses logs, puis démarrez-la à nouveau.",
  'the database does not exist in its container': "la base n'existe pas dans son conteneur",
  "The database's login was not set": "Le compte de la base n'a pas été configuré",
  "The database's volume was not made on the server":
    "Le volume de la base n'a pas été créé sur le serveur",
  'The disk of this database is {percent} % full: {used} of {size}. Past that size, {server} takes nothing new.':
    'Le disque de cette base est plein à {percent} % : {used} sur {size}. Au-delà de cette taille, {server} ne prend plus rien de nouveau.',
  "The environment's network was not made on the server":
    "Le réseau de l'environnement n'a pas été créé sur le serveur",
  'The images of this organization fill its registry quota. Deployments that build wait until image retention frees space; rollbacks still work.':
    'Les images de cette organisation remplissent son quota de registre. Les déploiements qui construisent attendent que la rétention des images libère de la place ; les retours arrière fonctionnent toujours.',
  'The last operation of this database failed: start it.':
    'La dernière opération de cette base a échoué : démarrez-la.',
  'The last update was undone: the database runs the image it had.':
    "La dernière mise à jour a été annulée : la base tourne sur l'image qu'elle avait.",
  'The members could not be read. Try again.': "Les membres n'ont pas pu être lus. Réessayez.",
  "The name of this environment, or its project's slug, cannot be part of an address: each starts with a letter and has at most 40 lowercase letters, digits and hyphens. Rename it, then create the database.":
    "Le nom de cet environnement, ou le slug de son projet, ne peut pas faire partie d'une adresse : chacun commence par une lettre et a au plus 40 minuscules, chiffres et tirets. Renommez-le, puis créez la base.",
  'The newer version did not accept connections within 10 minutes.':
    "La nouvelle version n'a pas accepté de connexion en 10 minutes.",
  'The next deployment that must pull a private image from this registry will fail. Containers that already run are not affected.':
    'Le prochain déploiement qui devra récupérer une image privée de ce registre échouera. Les conteneurs déjà en marche ne sont pas touchés.',
  'The old password is refused at once. Linked apps are without the database until they have been deployed again, which starts right after.':
    "L'ancien mot de passe est refusé tout de suite. Les apps liées n'ont plus accès à la base tant qu'elles n'ont pas été redéployées, ce qui commence aussitôt.",
  'The old password no longer works, and these apps still use it: they are without this database until you deploy them.':
    "L'ancien mot de passe ne fonctionne plus, et ces apps l'utilisent encore : elles n'ont plus accès à cette base tant que vous ne les déployez pas.",
  'The old password still works, because these apps still use it. Deploy them, then finish the change.':
    "L'ancien mot de passe fonctionne toujours, car ces apps l'utilisent encore. Déployez-les, puis terminez le changement.",
  'The old password works until each of them has been deployed again with the new one.':
    "L'ancien mot de passe fonctionne jusqu'à ce que chacune ait été redéployée avec le nouveau.",
  'The one-command installer needs HTTPS and a production build. Set this server up by hand:':
    "L'installeur en une commande demande HTTPS et un build de production. Configurez ce serveur à la main :",
  '3. Start shipkeep-agent. It verifies the fingerprint, enrolls, then deletes the token.':
    "3. Démarrez shipkeep-agent. Il vérifie l'empreinte, s'inscrit, puis supprime le jeton.",
  '30 d': '30 j',
  '32 letters and digits': '32 lettres et chiffres',
  '4.2 GiB': '4,2 Gio',
  '512Mi (default)': '512Mi (par défaut)',
  '1Gi (default)': '1Gi (par défaut)',
  '5xx errors': 'Erreurs 5xx',
  '6-digit TOTP code': 'Code TOTP à 6 chiffres',
  '7 d': '7 j',
  '8 GiB': '8 Gio',
  'A new database {name}-restore is created alongside. Nothing is overwritten.':
    "Une nouvelle base {name}-restore est créée à côté. Rien n'est écrasé.",
  'A new replica only receives traffic after it answers here.':
    "Une nouvelle réplique ne reçoit du trafic qu'après avoir répondu ici.",
  'A project groups the environments of a client or a product. Each environment has its own resources, variables and rights.':
    "Un projet regroupe les environnements d'un client ou d'un produit. Chaque environnement a ses ressources, ses variables et ses droits.",
  "A role set here replaces the person's project role here.":
    'Un rôle défini ici remplace ici le rôle de la personne sur le projet.',
  'A setup was previously started. Starting again replaces that setup key.':
    'Une configuration a déjà été commencée. La recommencer remplace sa clé de configuration.',
  'API token': "jeton d'API",
  'assistant (MCP)': 'assistant (MCP)',
  'command line': 'ligne de commande',
  'An assistant, through the MCP server of the command line. The program says so itself.':
    "Un assistant, par le serveur MCP de la ligne de commande. C'est le programme qui le dit.",
  'The command line. The program says so itself.':
    "La ligne de commande. C'est le programme qui le dit.",
  'API token details and confirmation': "Détails du jeton d'API et confirmation",
  'API token list': "Liste des jetons d'API",
  'API tokens': 'Jetons API',
  'API tokens could not be loaded. Try again before making changes.':
    "Les jetons d'API n'ont pas pu être chargés. Réessayez avant toute modification.",
  'API tokens of this project': "Jetons d'API de ce projet",
  'API tokens, expiry and current access': "Jetons d'API, expiration et accès actuel",
  Access: 'Accès',
  Account: 'Compte',
  Action: 'Action',
  Active: 'Actif',
  Actor: 'Acteur',
  'Actor ID': "ID de l'acteur",
  'Add a code from your authenticator to protect sign-in.':
    "Ajoutez un code de votre application d'authentification pour protéger la connexion.",
  'Add a member': 'Ajouter un membre',
  'Add a registry': 'Ajouter un registre',
  'Add a server': 'Ajouter un serveur',
  'Add member': 'Ajouter',
  'Add storage': 'Ajouter un stockage',
  'Add this key to your authenticator as a time-based code: six digits, 30 seconds. It expires at {time}.':
    "Ajoutez cette clé à votre application d'authentification comme code temporel : six chiffres, 30 secondes. Elle expire à {time}.",
  'Add your first server': 'Ajouter un premier serveur',
  Added: 'Ajouté',
  Address: 'Adresse',
  'Address {n} is not an IP address.': "L'adresse {n} n'est pas une adresse IP.",
  'Address {n} is not an IPv4 or IPv6 address.':
    "L'adresse {n} n'est pas une adresse IPv4 ou IPv6.",
  'Address {n} is private or reserved. Enter the address visitors reach.':
    "L'adresse {n} est privée ou réservée. Saisissez l'adresse que joignent les visiteurs.",
  'Address {n}: write the IPv4 address without the ::ffff: prefix.':
    "Adresse {n} : écrivez l'adresse IPv4 sans le préfixe ::ffff:.",
  Addresses: 'Adresses',
  'Agent actions': "Actions de l'agent",
  Agents: 'Agents',
  All: 'Tout',
  'All environments': 'Tous les environnements',
  'All projects': 'Tous les projets',
  'All your other sessions will be signed out.': 'Toutes vos autres sessions seront fermées.',
  'Allow a script or tool to act with the permissions you choose, never more than your own. Keep tokens private. You can have up to 50 active tokens.':
    "Permettez à un script ou à un outil d'agir avec les droits que vous choisissez, jamais plus que les vôtres. Gardez vos jetons privés. Vous pouvez avoir jusqu'à 50 jetons actifs.",
  'Already have a code?': 'Vous avez déjà un code ?',
  'Already registered?': 'Déjà inscrit ?',
  'An already built image, from any registry.':
    "Une image déjà construite, depuis n'importe quel registre.",
  'An in-place restore requires typing the database name and admin approval (ADR 0013). By default, it restores into a new database.':
    "Une restauration en place demande de taper le nom de la base et l'accord d'un admin (ADR 0013). Par défaut, elle se fait dans une nouvelle base.",
  Appearance: 'Apparence',
  Application: 'Application',
  'Application name': "Nom de l'application",
  'Application sections': "Sections de l'application",
  'Apply filters': 'Appliquer',
  'Apps live': 'Applications en ligne',
  'Audit events': "Événements d'audit",
  'Audit log': "Journal d'audit",
  'Authentication code': "Code d'authentification",
  'Authentication or recovery code': "Code d'authentification ou de récupération",
  'Authenticator code': "Code d'authentification",
  'Authenticator setup key': "Clé de configuration de l'application",
  "Automatic HTTPS via Let's Encrypt once the domain points at the server.":
    "HTTPS automatique via Let's Encrypt dès que le domaine pointe vers le serveur.",
  "Automatic HTTPS via Let's Encrypt. Caddy routes to healthy instances only.":
    "HTTPS automatique via Let's Encrypt. Caddy route vers les instances saines uniquement.",
  'Back to TOTP code': 'Retour au code TOTP',
  'Back to sign in': 'Retour à la connexion',
  'Back up': 'Sauvegarder',
  Backup: 'Sauvegarde',
  Backups: 'Sauvegardes',
  'Backups to your S3, confirmed restore': 'Sauvegardes vers votre S3, restauration confirmée',
  'Before (your local time)': 'Avant (heure locale)',
  Black: 'Noir',
  Branch: 'Branche',
  Breadcrumb: "Fil d'Ariane",
  Build: 'Build',
  'Build context': 'Contexte de build',
  Stage: 'Étape',
  CPU: 'CPU',
  Cancel: 'Annuler',
  'Cancel deployment': 'Annuler le déploiement',
  Capacity: 'Capacité',
  Certificate: 'Certificat',
  Certificates: 'Certificats',
  Change: 'Modifier',
  'Change applications and deploy them': 'Modifier les applications et les déployer',
  'Change environment settings': "Modifier les réglages de l'environnement",
  'Change organization settings': "Modifier les réglages de l'organisation",
  'Change project settings': 'Modifier les réglages du projet',
  'Change role': 'Changer le rôle',
  'Change role of {email}': 'Changer le rôle de {email}',
  'Change your password': 'Changer de mot de passe',
  'Changes in release {n}': 'Changements de la version {n}',
  'Changes to save': 'Changements à enregistrer',
  'Changes to shipkeep.yml': 'Changements de shipkeep.yml',
  'Changing it signs out your other sessions.': 'Le changer ferme vos autres sessions.',
  'Check session again': 'Vérifier à nouveau',
  'Check status again': 'Vérifier à nouveau',
  'Check the marked fields before continuing.': 'Vérifiez les champs signalés avant de continuer.',
  'Check your information and try again.': 'Vérifiez vos informations et réessayez.',
  'Checking two-factor authentication…': 'Vérification de la double authentification…',
  'Checking your session…': 'Vérification de votre session…',
  Choose: 'Choisir',
  'Choose a name that identifies the tool using this token.':
    "Choisissez un nom qui identifie l'outil qui utilise ce jeton.",
  'Choose at least one permission for this token.':
    'Choisissez au moins une permission pour ce jeton.',
  'Choose one of the available lifetimes.': "Choisissez l'une des durées proposées.",
  Clear: 'Effacer',
  Clone: 'Cloner',
  Close: 'Fermer',
  'Close menu': 'Fermer le menu',
  'Code received': 'Code reçu',
  'Code sent to {email} if it has an account. It expires in 30 minutes.':
    'Code envoyé à {email} si un compte existe. Il expire dans 30 minutes.',
  'Code type': 'Type de code',
  Command: 'Commande',
  'Commit directly': 'Commiter directement',
  Configuration: 'Configuration',
  'Configuration changes': 'Changements de configuration',
  'Configuration saved. Deploy when you are ready to apply it.':
    "Configuration enregistrée. Déployez quand vous voulez l'appliquer.",
  'Configuration version': 'Version de la configuration',
  Configure: 'Configurer',
  'Confirm this security change': 'Confirmer ce changement de sécurité',
  'Confirm your authenticator': "Confirmez votre application d'authentification",
  Connect: 'Connecter',
  'Connection lost. You can retry this request.': 'Connexion perdue. Vous pouvez réessayer.',
  Container: 'Conteneur',
  'Container image': 'Image de conteneur',
  Continue: 'Continuer',
  'Continue to sign in': 'Continuer vers la connexion',
  'Control plane': 'Plan de contrôle',
  'Copied. Save it in a secure place.': 'Copié. Conservez-le en lieu sûr.',
  Copy: 'Copier',
  'Copy API token': "Copier le jeton d'API",
  'Copy recovery codes': 'Copier les codes de récupération',
  'Copy setup key': 'Copier la clé de configuration',
  'Could not copy. Select the text and copy it manually.':
    'Copie impossible. Sélectionnez le texte et copiez-le à la main.',
  'CPU (cores)': 'CPU (cœurs)',
  Create: 'Créer',
  'Create API token': "Créer le jeton d'API",
  'Create a join token': "Créer un jeton d'adhésion",
  'Create a project and an environment first.': "Créez d'abord un projet et un environnement.",
  'Create account': 'Créer le compte',
  'Create an API token': "Créer un jeton d'API",
  'Create an account': 'Créer un compte',
  'Create application': "Créer l'application",
  'Create and deploy': 'Créer et déployer',
  'Back to the resources': 'Retour aux ressources',
  '{name} is created: its first deployment is starting…':
    '{name} est créée : son premier déploiement démarre…',
  '{name} is created, but its first deployment could not start: {reason}':
    "{name} est créée, mais son premier déploiement n'a pas pu démarrer : {reason}",
  'Create environment': "Créer l'environnement",
  'Create environments': 'Créer des environnements',
  'Create organization': "Créer l'organisation",
  'Create project': 'Créer le projet',
  'Create projects': 'Créer des projets',
  'Create the database': 'Créer la base',
  Created: 'Créée',
  'created at the next deployment': 'créé au prochain déploiement',
  'Created by': 'Créé par',
  'Created {date}': 'Créé le {date}',
  creating: 'création',
  'Creating an organization makes you its owner, so it needs your password.':
    'Créer une organisation vous en rend propriétaire : votre mot de passe est demandé.',
  'Creating…': 'Création…',
  'Current password': 'Mot de passe actuel',
  detached: 'détaché',
  'Disk (GiB)': 'Disque (Gio)',
  DNS: 'DNS',
  'Danger zone': 'Zone de danger',
  Data: 'Données',
  Database: 'Base',
  Databases: 'Bases de données',
  Date: 'Date',
  Delete: 'Supprimer',
  'Delete the application': "Supprimer l'application",
  'Delete the organization': "Supprimer l'organisation",
  'Delete {name}': 'Supprimer {name}',
  'Deleting…': 'Suppression…',
  Deploy: 'Déployer',
  'Deploy an application': 'Déployer une application',
  'Deploy strategy': 'Stratégie de déploiement',
  Deployed: 'Déployé',
  'Deploying…': 'Déploiement…',
  Deployment: 'Déploiement',
  'Deployment {id}': 'Déploiement {id}',
  'Deployment {release}': 'Déploiement {release}',
  Deployments: 'Déploiements',
  'Deployments · 24 h': 'Déploiements · 24 h',
  'Developers can deploy here.': 'Les développeurs peuvent y déployer.',
  'Disable two-factor authentication': 'Désactiver la double authentification',
  Disk: 'Disque',
  'Read-only root': 'Racine en lecture seule',
  'Docker image': 'Image Docker',
  'Dockerfile, Railpack, Nixpacks or image': 'Dockerfile, Railpack, Nixpacks ou image',
  Domain: 'Domaine',
  Domains: 'Domaines',
  Done: 'Terminé',
  'Drop-in MySQL replacement.': 'Remplacement compatible de MySQL.',
  Duration: 'Durée',
  'Each code works only once.': "Chaque code ne fonctionne qu'une fois.",
  'Each organization owns its servers, projects and members.':
    'Chaque organisation possède ses serveurs, ses projets et ses membres.',
  'Each server lists its own under Resources': 'Chaque serveur liste les siens dans Ressources',
  Edit: 'Modifiez',
  'Edit shipkeep.yml': 'Modifier shipkeep.yml',
  'Change the name of {name}': 'Modifier le nom de {name}',
  'The name shown in Shipkeep. Nothing changes on the server: its applications keep running.':
    'Le nom affiché dans Shipkeep. Rien ne change sur le serveur : ses applications continuent de tourner.',
  'Someone else changed this name meanwhile. Reload the page to see it.':
    "Quelqu'un d'autre a modifié ce nom entre-temps. Rechargez la page pour le voir.",
  'Edit the public addresses of {name}': 'Modifier les adresses publiques de {name}',
  Email: 'E-mail',
  'Empty: the image default': "Vide : celle de l'image",
  Enable: 'Activer',
  'Enable two-factor authentication': 'Activer la double authentification',
  Enabled: 'Activé',
  'Encrypted sessions · TOTP 2FA · no telemetry':
    'Sessions chiffrées · 2FA TOTP · aucune télémétrie',
  Endpoint: "Point d'accès",
  Engine: 'Moteur',
  'Enter a valid email address.': 'Entrez une adresse e-mail valide.',
  'Enter at most {n} addresses.': 'Saisissez au plus {n} adresses.',
  'Enter it': 'Le saisir',
  'Enter one complete 32-character recovery code.':
    'Entrez un code de récupération complet de 32 caractères.',
  'Enter the code': 'Saisir le code',
  'Enter the code from your authenticator app.':
    "Entrez le code de votre application d'authentification.",
  'Enter the email address of your account. We send a new verification code.':
    "Entrez l'e-mail de votre compte. Nous envoyons un nouveau code de vérification.",
  'Enter the six-digit authenticator code.': "Entrez le code d'authentification à six chiffres.",
  'Enter the six-digit code from your authenticator.':
    'Entrez le code à six chiffres de votre application.',
  'Enter your current password (15–128 characters).':
    'Entrez votre mot de passe actuel (15 à 128 caractères).',
  'Enter your current password to get a setup key.':
    'Entrez votre mot de passe actuel pour obtenir une clé de configuration.',
  'Enter your name.': 'Entrez votre nom.',
  'Env.': 'Env.',
  Environment: 'Environnement',
  'Environment sections': "Sections de l'environnement",
  Environments: 'Environnements',
  Epoch: 'Époque',
  Errors: 'Erreurs',
  'Every application runs its last release': 'Chaque application sert sa dernière version',
  'Every change is recorded, newest first. If recording fails, the change fails too.':
    "Chaque changement est enregistré, du plus récent au plus ancien. Si l'enregistrement échoue, le changement échoue aussi.",
  'Every server sends heartbeats': 'Tous les serveurs envoient leur heartbeat',
  'Exact ID.': 'ID exact.',
  'Exact name, such as deployment.created.': 'Nom exact, par exemple deployment.created.',
  Expired: 'Expiré',
  Expires: 'Expire',
  'Expires after': 'Expire après',
  'Expires {date}.': 'Expiration : {date}.',
  'Export as JSON Lines': 'Exporter en JSON Lines',
  'Exporting…': 'Export…',
  'Exposed port': 'Port exposé',
  File: 'Fichier',
  Filter: 'Filtrer',
  'Filter audit events': "Filtrer les événements d'audit",
  Finished: 'Terminé',
  Firewall: 'Pare-feu',
  'First start': 'Premier démarrage',
  'Fix these configuration errors:': 'Corrigez ces erreurs de configuration :',
  'Follows the setting of your system.': 'Suit le réglage de votre système.',
  Forgot: 'Oubli',
  'Forgot password': 'Mot de passe oublié',
  'Forgot?': 'Oublié ?',
  Fri: 'ven.',
  'From (your local time)': 'Depuis (heure locale)',
  'From a shipkeep.yml': 'Depuis un shipkeep.yml',
  'From a source': 'Depuis une source',
  General: 'Général',
  'Get setup key': 'Obtenir la clé de configuration',
  'Git sources': 'Sources Git',
  'GitHub repository': 'Dépôt GitHub',
  'Give role': 'Donner le rôle',
  'Give someone a role': "Donner un rôle à quelqu'un",
  'How to change it': 'Comment le changer',
  'Health check': 'Contrôle de santé',
  'Healthy after': 'Saine après',
  'Hide changes': 'Masquer les changements',
  'Hide changes in release {n}': 'Masquer les changements de la version {n}',
  'I have saved these codes': "J'ai enregistré ces codes",
  'I have saved this token': "J'ai enregistré ce jeton",
  Identifier: 'Identifiant',
  'Identity and build of the application. Every value comes from its shipkeep.yml.':
    "Identité et build de l'application. Chaque valeur vient de son shipkeep.yml.",
  'If a server fails': 'En cas de panne',
  'The password was changed, but the old one was not removed and still works.':
    "Le mot de passe a été changé, mais l'ancien n'a pas été retiré et fonctionne toujours.",
  'The password was not changed, and the current one still works.':
    "Le mot de passe n'a pas été changé, et l'actuel fonctionne toujours.",
  'The previous container was not removed': "Le conteneur précédent n'a pas été supprimé",
  'The previous version did not come back either':
    "La version précédente n'est pas revenue non plus",
  'the server did not answer in time': "le serveur n'a pas répondu à temps",
  'the server did not answer in time. Check that it is connected, then try again':
    "le serveur n'a pas répondu à temps. Vérifiez qu'il est connecté, puis réessayez",
  "The server did not apply the private network set that names this environment's network within 10 minutes. Its agent may refuse it: the server's page says why it cannot serve routed networks.":
    "Le serveur n'a pas appliqué en 10 minutes le réseau privé de cet environnement. Son agent le refuse peut-être : la page du serveur dit pourquoi il ne peut pas servir de réseau routé.",
  "The server did not pull the engine's image": "Le serveur n'a pas téléchargé l'image du moteur",
  'The server did not say in time whether the data is gone. Check that it is connected, then delete the database again.':
    "Le serveur n'a pas dit à temps si les données ont disparu. Vérifiez qu'il est connecté, puis supprimez la base à nouveau.",
  'The server no longer has the volume of this database: its disk was replaced, or the volume was removed there. Nothing was started, since the database would start empty. Restore the disk of that server, then start it again.':
    "Le serveur n'a plus le volume de cette base : son disque a été remplacé, ou le volume y a été supprimé. Rien n'a été démarré, car la base démarrerait vide. Restaurez le disque de ce serveur, puis démarrez-la à nouveau.",
  'The server that holds the data of this database was removed, so it cannot run.':
    'Le serveur qui contient les données de cette base a été retiré : elle ne peut pas tourner.',
  "the server's Docker does not go through its egress proxy":
    'le Docker du serveur ne passe pas par son proxy de sortie',
  'The usage could not be loaded.': "L'utilisation n'a pas pu être chargée.",
  'The volume {name} has grown {extra} past its {size}. This application keeps running, but {server} takes nothing new until you raise that size in shipkeep.yml and deploy, or remove files.':
    'Le volume {name} dépasse de {extra} ses {size}. Cette application continue de tourner, mais {server} ne prend plus rien de nouveau : augmentez cette taille dans shipkeep.yml et déployez, ou supprimez des fichiers.',
  'The volume {name} is {percent} % full: {used} of {size}. Raise its size in shipkeep.yml and deploy, or remove files.':
    'Le volume {name} est plein à {percent} % : {used} sur {size}. Augmentez sa taille dans shipkeep.yml et déployez, ou supprimez des fichiers.',
  'the volume is not on the server any more': "le volume n'est plus sur le serveur",
  'This account already owns as many organizations as it may. Ask the operator of this installation for more.':
    "Ce compte possède déjà autant d'organisations qu'il le peut. Demandez-en davantage à l'opérateur de cette installation.",
  'This database already runs the newest version offered.':
    'Cette base tourne déjà sur la version la plus récente proposée.',
  'This database already runs.': 'Cette base tourne déjà.',
  'This database could not be read.': "Cette base n'a pas pu être lue.",
  'This database does not exist in this environment, or you cannot see it.':
    "Cette base n'existe pas dans cet environnement, ou vous ne pouvez pas la voir.",
  'This database holds {extra} more than its {size}. It keeps running, but {server} takes nothing new until it gets a larger disk or some data is deleted.':
    "Cette base dépasse de {extra} ses {size}. Elle continue de tourner, mais {server} ne prend plus rien de nouveau tant que son disque n'est pas agrandi ou que des données ne sont pas supprimées.",
  'changing its size': 'changement de taille',
  'Change the size': 'Changer la taille',
  'The last change of size was undone: the database has the one it had.':
    "Le dernier changement de taille a été annulé : la base a celle qu'elle avait.",
  'Linked apps lose their connection while it restarts. If it does not accept connections with this size within 10 minutes, it comes back as it is now.':
    "Les apps liées perdent leur connexion pendant qu'elle redémarre. Si elle n'accepte pas de connexion avec cette taille en 10 minutes, elle revient comme elle est maintenant.",
  'It does not run: it gets this size with its next start.':
    'Elle ne tourne pas : elle prend cette taille à son prochain démarrage.',
  'Nothing stops for this: the disk is what its server keeps for its data, not a limit.':
    "Rien ne s'arrête pour cela : le disque est ce que son serveur garde pour ses données, pas une limite.",
  'MongoDB keeps its latest changes, which a backup needs, in the room it was created with. For more of it, restore a backup into a new database with a larger disk.':
    "MongoDB garde ses derniers changements, dont une sauvegarde a besoin, dans la place qu'elle avait à sa création. Pour en avoir plus, restaurez une sauvegarde dans une nouvelle base avec un disque plus grand.",
  'Its server has no room for this size:': "Son serveur n'a pas la place pour cette taille :",
  'The data of this database takes more than that: choose a larger disk.':
    'Les données de cette base prennent plus que cela : choisissez un disque plus grand.',
  'Its server has not measured its data yet. Try again in about ten minutes, or keep the disk it has.':
    "Son serveur n'a pas encore mesuré ses données. Réessayez dans une dizaine de minutes, ou gardez le disque qu'elle a.",
  'With its new limits, the database did not accept connections within 10 minutes.':
    "Avec ses nouvelles limites, la base n'a pas accepté de connexion en 10 minutes.",
  'The database did not come back with its previous limits either':
    "La base n'est pas revenue non plus avec ses limites précédentes",
  'This database is stopped.': 'Cette base est arrêtée.',
  'This organization has reached its deployments for this hour. Rollbacks still work.':
    'Cette organisation a atteint ses déploiements pour cette heure. Les retours arrière fonctionnent toujours.',
  'This organization has reached its limit of servers. Remove a server before adding another.':
    "Cette organisation a atteint sa limite de serveurs. Retirez un serveur avant d'en ajouter un autre.",
  'This organization has reached its log volume for today.':
    'Cette organisation a atteint son volume de logs du jour.',
  'This organization made too many requests this minute. Wait before trying again.':
    'Cette organisation a fait trop de requêtes cette minute. Attendez avant de réessayer.',
  'This organization reached its log volume for today at {time}: newer lines are not kept until the day ends (UTC).':
    "Cette organisation a atteint son volume de logs du jour à {time} : les lignes plus récentes ne sont pas gardées jusqu'à la fin du jour (UTC).",
  TiB: 'Tio',
  'Too many organizations were created from your network today. Try again later.':
    "Trop d'organisations ont été créées depuis votre réseau aujourd'hui. Réessayez plus tard.",
  'Volumes nothing uses': "Volumes que plus rien n'utilise",
  'Files left by an application that was deleted, or that no longer names the volume in its shipkeep.yml, and by a database that was restored in place. They stay on their server until you delete them.':
    "Des fichiers laissés par une application supprimée, ou qui ne nomme plus le volume dans son shipkeep.yml, et par une base restaurée en place. Ils restent sur leur serveur jusqu'à ce que vous les supprimiez.",
  'The volumes of this environment could not be read.':
    "Les volumes de cet environnement n'ont pas pu être lus.",
  'on {server} · unused since {since}': 'sur {server} · inutilisé depuis le {since}',
  'server removed': 'serveur retiré',
  'not deleted': 'pas supprimé',
  'Volume name': 'Nom du volume',
  'Delete the files': 'Supprimer les fichiers',
  'Remove the entry': "Retirer l'entrée",
  'Its files are deleted from {server}, and nothing can bring them back.':
    'Ses fichiers sont supprimés de {server}, et rien ne peut les ramener.',
  'Its server was removed from Shipkeep, so only this entry goes: the files stay on the disk of {server}.':
    'Son serveur a été retiré de Shipkeep : seule cette entrée disparaît, et les fichiers restent sur le disque de {server}.',
  'If {application} names this volume again in its shipkeep.yml, it finds these files as they are: keep them if that may happen.':
    'Si {application} nomme à nouveau ce volume dans son shipkeep.yml, elle retrouve ces fichiers tels quels : gardez-les si cela peut arriver.',
  'The files of {name} are deleted.': 'Les fichiers de {name} sont supprimés.',
  'The entry of {name} is removed. Its files stay on the disk of {server}.':
    "L'entrée de {name} est retirée. Ses fichiers restent sur le disque de {server}.",
  'A restore uses this volume. Delete it once the restore has ended.':
    'Une restauration utilise ce volume. Supprimez-le une fois la restauration terminée.',
  'A restore writes to it now, since {at}.':
    'Une restauration y écrit en ce moment, depuis le {at}.',
  'Left by a restore that failed on {at}.': 'Laissé par une restauration qui a échoué le {at}.',
  'What its database held before it was restored on {at}.':
    "Ce que sa base contenait avant d'être restaurée le {at}.",
  'It holds what its database had before it was restored: what was written after that backup is nowhere else.':
    "Il contient ce que sa base avait avant d'être restaurée : ce qui a été écrit après cette sauvegarde n'est nulle part ailleurs.",
  'Move to another server': 'Déplacer vers un autre serveur',
  '{server} does not answer, and still holds this app: a restore would wait for it. Bring it back, or remove it on the Servers page, then restore on another server.':
    "{server} ne répond pas et garde encore cette application : une restauration l'attendrait. Faites-le revenir, ou retirez-le sur la page Serveurs, puis restaurez sur un autre serveur.",
  'Restoring replaces the data of this app. An administrator of this environment can do it.':
    'Restaurer remplace les données de cette application. Un administrateur de cet environnement peut le faire.',
  'Each backup takes the place of what its volume holds now. What the app wrote since is no longer used: it is kept on a detached volume, named with the date, until someone deletes it.':
    "Chaque sauvegarde prend la place de ce que son volume contient. Ce que l'application a écrit depuis n'est plus utilisé : c'est gardé sur un volume détaché, nommé avec la date, jusqu'à ce que quelqu'un le supprime.",
  '{server} was removed from Shipkeep: the app comes back on another server, from a backup of each volume.':
    "{server} a été retiré de Shipkeep : l'application revient sur un autre serveur, à partir d'une sauvegarde de chaque volume.",
  'No backup yet': 'Pas encore de sauvegarde',
  'Choose a backup': 'Choisir une sauvegarde',
  'Left as it is: no backup yet': 'Laissé comme il est : pas encore de sauvegarde',
  'On another server, the app takes a backup of every volume, and there is none yet of: {volumes}. Back up first.':
    "Sur un autre serveur, l'application emporte une sauvegarde de chaque volume, et il n'y en a pas encore de : {volumes}. Sauvegardez d'abord.",
  'A backup of {volumes} is under way. The app can move once it has ended.':
    "Une sauvegarde de {volumes} est en cours. L'application peut partir une fois qu'elle est terminée.",
  'Leave it as it is': 'Le laisser comme il est',
  'From deleted volumes': 'De volumes supprimés',
  'On another server, the app takes a backup of every volume. Choose one for: {volumes}.':
    "Sur un autre serveur, l'application emporte une sauvegarde de chaque volume. Choisissez-en une pour : {volumes}.",
  'Afterwards, point these domains at the new server: {domains}. Until then, nobody reaches the app. Shipkeep changes no DNS record.':
    "Ensuite, faites pointer ces domaines vers le nouveau serveur : {domains}. D'ici là, personne ne joint l'application. Shipkeep ne change aucun enregistrement DNS.",
  'Move the app': "Déplacer l'application",
  'The app goes on while the backups are brought back into new volumes. It is then deployed on them, and visitors see its maintenance page meanwhile.':
    "L'application continue pendant que les sauvegardes reviennent dans de nouveaux volumes. Elle est ensuite déployée dessus, et les visiteurs voient sa page de maintenance pendant ce temps.",
  'The backups are brought back into new volumes, then the app starts on them.':
    "Les sauvegardes reviennent dans de nouveaux volumes, puis l'application démarre dessus.",
  'No other deployment of this app runs until then. Cancelling that one gives the restore up, and changes nothing.':
    "Aucun autre déploiement de cette application ne tourne d'ici là. Annuler celui-là abandonne la restauration, et ne change rien.",
  '{server} needs room for the app and for its volumes.':
    "{server} doit avoir de la place pour l'application et pour ses volumes.",
  'To lose nothing of what it writes: stop the app, back its volumes up, then move it.':
    "Pour ne rien perdre de ce qu'elle écrit : arrêtez l'application, sauvegardez ses volumes, puis déplacez-la.",
  'The server no longer has this volume: its disk was replaced, or the volume was removed there.':
    "Le serveur n'a plus ce volume : son disque a été remplacé, ou le volume y a été supprimé.",
  'The volume was deleted, or its server was removed.':
    'Le volume a été supprimé, ou son serveur a été retiré.',
  'Files were removed or cut short while they were read. Pause the app during the backup, or back it up when it is quieter.':
    "Des fichiers ont été supprimés ou raccourcis pendant leur lecture. Mettez l'application en pause pendant la sauvegarde, ou sauvegardez quand elle est plus calme.",
  'The volume holds something that no backup keeps, such as a device: remove it, then try again.':
    "Le volume contient quelque chose qu'aucune sauvegarde ne garde, comme un périphérique : retirez-le, puis réessayez.",
  'The server could not pause the app.': "Le serveur n'a pas pu mettre l'application en pause.",
  'The volume takes longer to read than the 15 minutes an app may stay paused: back it up without the pause.':
    'Le volume demande plus que les 15 minutes pendant lesquelles une application peut rester en pause : sauvegardez-le sans la pause.',
  'A deployment of the app was under way.': "Un déploiement de l'application était en cours.",
  'The volume was not on its server yet, or was being deleted.':
    "Le volume n'était pas encore sur son serveur, ou était en cours de suppression.",
  'The server that holds this volume was removed.':
    'Le serveur qui contient ce volume a été retiré.',
  'This cannot be undone. Type the name of its volume to confirm:':
    'Action irréversible. Tapez le nom de son volume pour confirmer :',
  'It is the last good backup of this volume: nothing else could bring its files back.':
    "C'est la dernière sauvegarde réussie de ce volume : rien d'autre ne pourrait ramener ses fichiers.",
  'The restore of {volumes} asked on {at} changed nothing.':
    "La restauration de {volumes} demandée le {at} n'a rien changé.",
  'The backups of {volumes} are being brought back into new volumes since {at}. The app goes on until then.':
    "Les sauvegardes de {volumes} reviennent dans de nouveaux volumes depuis le {at}. L'application continue d'ici là.",
  'The data of {volumes} is back. The app is being deployed on it.':
    "Les données de {volumes} sont revenues. L'application est en cours de déploiement dessus.",
  'See the deployment': 'Voir le déploiement',
  'The volumes of this app could not be read.':
    "Les volumes de cette application n'ont pas pu être lus.",
  '{volumes} is a local volume: the replicas of this app stay on {server}.':
    '{volumes} est un volume local : les répliques de cette application restent sur {server}.',
  '{volumes} are local volumes: the replicas of this app stay on {server}.':
    '{volumes} sont des volumes locaux : les répliques de cette application restent sur {server}.',
  'This volume is not backed up yet, although two due times of its schedule have passed. The lines below say why.':
    "Ce volume n'est pas encore sauvegardé, alors que deux échéances de sa planification sont passées. Les lignes plus bas disent pourquoi.",
  'Nothing backs this volume up regularly: its last backup only gets older.':
    'Rien ne sauvegarde ce volume régulièrement : sa dernière sauvegarde ne fait que vieillir.',
  'This volume is not backed up: give it a backup: in shipkeep.yml, or losing its server loses its files.':
    "Ce volume n'est pas sauvegardé : donnez-lui un backup: dans shipkeep.yml, sinon perdre son serveur perd ses fichiers.",
  'next one {at}, your time': 'la prochaine le {at}, à votre heure',
  'Set in shipkeep.yml, under backup: of this volume.':
    'Se définit dans shipkeep.yml, sous backup: de ce volume.',
  'Back up now': 'Sauvegarder maintenant',
  'Pause the app while its files are read, 15 minutes at most':
    "Mettre l'application en pause pendant la lecture de ses fichiers, 15 minutes au plus",
  'Backups of deleted databases and volumes': 'Sauvegardes de bases et de volumes supprimés',
  'An app of this environment with a volume of this name can take one of them back: its storage section offers them when it restores.':
    'Une application de cet environnement qui a un volume de ce nom peut en reprendre une : sa section stockage les propose quand elle restaure.',
  'The restored data does not have as many keys as the backup recorded.':
    "Les données restaurées n'ont pas autant de clés que la sauvegarde en avait noté.",
  'The restored data does not have as many tables as the backup recorded.':
    "Les données restaurées n'ont pas autant de tables que la sauvegarde en avait noté.",
  'The restored database did not answer when its keys were counted.':
    "La base restaurée n'a pas répondu quand ses clés ont été comptées.",
  'The restored database did not answer when its tables were counted.':
    "La base restaurée n'a pas répondu quand ses tables ont été comptées.",
  'The engine refused what the backup holds.': 'Le moteur a refusé ce que la sauvegarde contient.',
  "The backup holds what only the engine's administrator may create.":
    "La sauvegarde contient ce que seul l'administrateur du moteur peut créer.",
  'The archive is not in the bucket any more.': "L'archive n'est plus dans le bucket.",
  "The archive in the bucket is not this backup's.":
    "L'archive du bucket n'est pas celle de cette sauvegarde.",
  'The archive is cut short, or was changed.': "L'archive est incomplète, ou a été modifiée.",
  'The storage refused to give the backup back: check the credentials and the permissions of the backup storage.':
    'Le stockage a refusé de rendre la sauvegarde : vérifiez les identifiants et les droits du stockage de sauvegarde.',
  'The server had no processor left for a second database beside what it runs.':
    "Le serveur n'avait plus de processeur pour une deuxième base à côté de ce qu'il fait tourner.",
  'The server had no memory left for a second database beside what it runs.':
    "Le serveur n'avait plus de mémoire pour une deuxième base à côté de ce qu'il fait tourner.",
  'The server had no disk space left for the restored data beside what it holds.':
    "Le serveur n'avait plus de place sur le disque pour les données restaurées à côté de ce qu'il garde.",
  'The server took nothing new when the test was due.':
    'Le serveur ne prenait rien de nouveau au moment du test.',
  'The server stopped answering during the test.':
    'Le serveur a cessé de répondre pendant le test.',
  'The server was removed during the test.': 'Le serveur a été retiré pendant le test.',
  'The agent of its server is too old for restore tests. Upgrade it on the Servers page.':
    "L'agent de son serveur est trop ancien pour les tests de restauration. Mettez-le à jour sur la page Serveurs.",
  "The server did not pull the engine's image.": "Le serveur n'a pas téléchargé l'image du moteur.",
  'The scratch database did not accept connections.':
    "La base d'essai n'a pas accepté de connexions.",
  'The agent of its server stopped during the test.':
    "L'agent de son serveur s'est arrêté pendant le test.",
  'The scratch database ran out of memory, with as much as the database had. The backup may well come back into one with more.':
    "La base d'essai a manqué de mémoire, avec autant que la base d'origine. La sauvegarde peut très bien revenir dans une base qui en a plus.",
  'The scratch database ran out of memory: a test gives it 1 GiB at most. The backup may well come back into a database with more.':
    "La base d'essai a manqué de mémoire : un test lui donne 1 Gio au plus. La sauvegarde peut très bien revenir dans une base qui en a davantage.",
  'The test could not be run on the server.': "Le test n'a pas pu se faire sur le serveur.",
  'The test of this backup failed.': 'Le test de cette sauvegarde a échoué.',
  'encrypted, verified': 'chiffrée, vérifiée',
  'encrypted, being tested': 'chiffrée, test en cours',
  'would not come back': 'ne reviendrait pas',
  'It came back. How many keys it should have was not recorded, so nothing was compared.':
    "Elle est revenue. Le nombre de clés attendu n'avait pas été noté : rien n'a été comparé.",
  'It came back. How many tables it should have was not recorded, so nothing was compared.':
    "Elle est revenue. Le nombre de tables attendu n'avait pas été noté : rien n'a été comparé.",
  'every week': 'chaque semaine',
  'every week, no test has ended yet': "chaque semaine, aucun test n'est encore terminé",
  'every week, the next test comes with the backup of {at}':
    'chaque semaine, le prochain test vient avec la sauvegarde du {at}',
  'every week, the last test passed {age}': 'chaque semaine, le dernier test a réussi {age}',
  'every week, the last one that passed is {n} d old':
    'chaque semaine, le dernier réussi date de {n} j',
  'every week, but no test has passed lately':
    "chaque semaine, mais aucun test n'a réussi dernièrement",
  'every week, and the last backup tested would not come back':
    'chaque semaine, et la dernière sauvegarde testée ne reviendrait pas',
  'Verify by restoring': 'Vérifier en restaurant',
  'Restore one into a scratch database every week, to check that it comes back':
    "En restaurer une dans une base d'essai chaque semaine, pour vérifier qu'elle revient",
  'Its whole archive is read from the bucket each time: some storages charge for that. The scratch database is thrown away.':
    "Son archive entière est lue depuis le bucket à chaque fois, ce que certains stockages font payer. La base d'essai est jetée.",
  'The last backup tested would not come back: do not count on it.':
    'La dernière sauvegarde testée ne reviendrait pas : ne comptez pas sur elle.',
  'Two restore tests were due and none passed, so nothing proves that these backups come back.':
    "Deux tests de restauration étaient prévus et aucun n'a réussi : rien ne prouve que ces sauvegardes reviennent.",
  'The last test was not run.': "Le dernier test n'a pas eu lieu.",
  'Its server still holds what the last test made. It goes by itself.':
    'Son serveur garde encore ce que le dernier test a créé. Cela part tout seul.',
  'from the next deployment on': 'à partir du prochain déploiement',
  'The deployment that brought the data back was cancelled. The app runs on the data it had.':
    "Le déploiement qui ramenait les données a été annulé. L'application tourne sur les données qu'elle avait.",
  'The deployment that brought the data back failed, and says why. The app runs on the data it had.':
    "Le déploiement qui ramenait les données a échoué, et dit pourquoi. L'application tourne sur les données qu'elle avait.",
  'A deployment of this app is under way, and this backup would pause it. Try again once it has ended, or without the pause.':
    "Un déploiement de cette application est en cours, et cette sauvegarde la mettrait en pause. Réessayez une fois qu'il est terminé, ou sans la pause.",
  'A deployment of this app is under way. Try again once it has ended.':
    "Un déploiement de cette application est en cours. Réessayez une fois qu'il est terminé.",
  'This app is in maintenance. End it, then restore.':
    'Cette application est en maintenance. Terminez-la, puis restaurez.',
  'This app was never deployed: deploy it once, then restore its data.':
    "Cette application n'a jamais été déployée : déployez-la une fois, puis restaurez ses données.",
  'A backup of this volume is already under way.': 'Une sauvegarde de ce volume est déjà en cours.',
  'Restoring deploys this app again, and you may not deploy it. Ask an administrator of this environment.':
    'Restaurer déploie cette application de nouveau, et vous ne pouvez pas la déployer. Demandez à un administrateur de cet environnement.',
  'The server of its data was removed: choose the one to restore on.':
    'Le serveur de ses données a été retiré : choisissez celui où restaurer.',
  'That server does not answer. Try again once it is connected.':
    "Ce serveur ne répond pas. Réessayez une fois qu'il est connecté.",
  'The release that serves has no volume of that name: deploy the configuration that names it first.':
    "La release en service n'a pas de volume de ce nom : déployez d'abord la configuration qui le nomme.",
  'This volume is not on its server yet, or is being deleted: there is nothing to back up.':
    "Ce volume n'est pas encore sur son serveur, ou est en cours de suppression : il n'y a rien à sauvegarder.",
  'The server that holds this volume was removed from Shipkeep.':
    'Le serveur qui contient ce volume a été retiré de Shipkeep.',
  'On another server, this app would start without some of its volumes: give a backup of each.':
    'Sur un autre serveur, cette application démarrerait sans certains de ses volumes : donnez une sauvegarde de chacun.',
  'The agent of that server is too old for this. Upgrade it on the Servers page, then try again.':
    "L'agent de ce serveur est trop ancien pour cela. Mettez-le à jour sur la page Serveurs, puis réessayez.",
  'This volume is used again, so its files were not deleted.':
    "Ce volume est de nouveau utilisé : ses fichiers n'ont pas été supprimés.",
  'A copy of this volume is under way. Delete it once the copy has ended.':
    'Une copie de ce volume est en cours. Supprimez-le une fois la copie terminée.',
  'This volume is already being deleted.': 'Ce volume est déjà en cours de suppression.',
  'Its server is not connected, and only it can delete these files. Try again once it is back.':
    "Son serveur n'est pas connecté, et lui seul peut supprimer ces fichiers. Réessayez une fois qu'il est revenu.",
  'Untracked containers': 'Conteneurs non suivis',
  'The untracked containers could not be read.': 'Les conteneurs non suivis n’ont pas pu être lus.',
  'Try again': 'Réessayer',
  'This server runs them for an application of this organization, but no deployment it knows placed them here: after a restore from an older backup, they belong to deployments the backup does not know. Remove one once you have checked that it is no longer needed; its volumes stay.':
    "Ce serveur les fait tourner pour une application de cette organisation, mais aucun déploiement connu ne les y a placés : après la restauration d'une sauvegarde plus ancienne, ils appartiennent à des déploiements que la sauvegarde ne connaît pas. Supprimez-en un une fois vérifié qu'il ne sert plus ; ses volumes restent.",
  'The server removes {name} within a minute.': 'Le serveur supprime {name} dans la minute.',
  Update: 'Mettre à jour',
  'Update now': 'Mettre à jour maintenant',
  updating: 'mise à jour',
  Usage: 'Utilisation',
  'What its server keeps for it': 'Ce que son serveur lui réserve',
  'What this organization uses of each quota. At a limit, new work is refused: nothing that runs is ever stopped.':
    "Ce que cette organisation utilise de chaque quota. À une limite, le nouveau travail est refusé : rien de ce qui tourne n'est jamais arrêté.",
  'You may create {n} more organization on this installation.':
    'Vous pouvez encore créer {n} organisation sur cette installation.',
  'You may create {n} more organizations on this installation.':
    'Vous pouvez encore créer {n} organisations sur cette installation.',
  'Your account owns as many organizations as it may on this installation. Ask its operator for more.':
    "Votre compte possède déjà autant d'organisations qu'il le peut sur cette installation. Demandez-en davantage à son opérateur.",
  'application {app} · release {release} · unmatched since {since}':
    'application {app} · version {release} · non rattaché depuis le {since}',
  'Container name': 'Nom du conteneur',
  'Remove the container': 'Supprimer le conteneur',
  'The server stops and removes this container of {app}. Its volumes stay.':
    'Le serveur arrête et supprime ce conteneur de {app}. Ses volumes restent.',
  exited: 'arrêté',
  dead: 'hors service',
  created: 'créé',
  'no limit': 'sans limite',
  restarting: 'redémarre',
  'Servers to re-adopt': 'Serveurs à réadopter',
  'These servers present a certificate this installation does not know, as after a restore from a backup older than their last certificate renewal. Their applications keep running. Re-adopt a server you recognize: it connects again within 5 minutes, or, with an agent of 0.1.0-alpha.7 or earlier, once its agent is restarted (sudo systemctl restart shipkeep-agent).':
    "Ces serveurs présentent un certificat que cette installation ne connaît pas, comme après la restauration d'une sauvegarde plus ancienne que le dernier renouvellement de leur certificat. Leurs applications continuent de tourner. Réadoptez un serveur que vous reconnaissez : il se reconnecte dans les 5 minutes, ou, avec un agent 0.1.0-alpha.7 ou antérieur, une fois son agent redémarré (sudo systemctl restart shipkeep-agent).",
  '{name} is re-adopted: it connects again within 5 minutes, or once its agent is restarted if it runs 0.1.0-alpha.7 or earlier.':
    '{name} est réadopté : il se reconnecte dans les 5 minutes, ou une fois son agent redémarré s’il exécute 0.1.0-alpha.7 ou antérieur.',
  'The servers to re-adopt could not be read.': 'Les serveurs à réadopter n’ont pas pu être lus.',
  'refused since {since} · certificate valid until {until}':
    "refusé depuis le {since} · certificat valable jusqu'au {until}",
  'Re-adopt': 'Réadopter',
  certificate: 'certificat',
  'Check first that {name} holds this certificate: on that server, this command prints serial={serial}.':
    'Vérifiez d’abord que {name} détient ce certificat : sur ce serveur, cette commande affiche serial={serial}.',
  'Command to read the serial': 'Commande pour lire le numéro de série',
  'The certificate waiting for {name} changed before it was re-adopted, and nothing was re-adopted. Check the new serial on the server before you re-adopt it.':
    'Le certificat en attente pour {name} a changé avant sa réadoption, et rien n’a été réadopté. Vérifiez le nouveau numéro de série sur le serveur avant de le réadopter.',
  'Re-adopt {name}': 'Réadopter {name}',
  'Re-adopting…': 'Réadoption…',
  'Your password is required: {name} gets back what this organization lets a server do.':
    'Votre mot de passe est requis : {name} retrouve ce que cette organisation permet à un serveur.',
  'If this address can receive email, a verification code is on its way. Check your inbox and spam folder.':
    'Si cette adresse peut recevoir des e-mails, un code de vérification arrive. Vérifiez la boîte de réception et les spams.',
  'Failures during it do not count': 'Les échecs pendant ce délai ne comptent pas',
  Image: 'Image',
  'In place': 'En place',
  'In-memory key-value store: cache, queue, sessions.':
    'Clé-valeur en mémoire : cache, file, sessions.',
  Instances: 'Instances',
  Integrations: 'Intégrations',
  'Internal URL': 'URL interne',
  Interval: 'Intervalle',
  Issuer: 'Émetteur',
  'It is stopped. Starting it deploys again the version it ran before the stop.':
    "Elle est arrêtée. La démarrer redéploie la version qu'elle exécutait avant l'arrêt.",
  'It has no running replica.': "Elle n'a aucune réplique en marche.",
  'The license of MongoDB (SSPL) is not an open source one. It asks nothing of apps that keep their data there, but does of whoever offers MongoDB itself to others as a service.':
    "La licence de MongoDB (SSPL) n'est pas open source. Elle ne demande rien aux applications qui y gardent leurs données, mais engage ceux qui proposent MongoDB lui-même à d'autres comme un service.",
  'A backup is under way: the change begins once it has ended. The old password then works until each of them has been deployed again with the new one.':
    "Une sauvegarde est en cours : le changement commence une fois qu'elle est terminée. L'ancien mot de passe marche ensuite jusqu'à ce que chacune ait été redéployée avec le nouveau.",
  'The backup under way is cancelled first. The old password is then refused, and linked apps are without the database until they have been deployed again, which starts right after.':
    "La sauvegarde en cours est d'abord annulée. L'ancien mot de passe est ensuite refusé, et les applications liées sont sans la base jusqu'à leur redéploiement, qui commence juste après.",
  'The change waits for the end of a backup, and the old password still works. The backup is cancelled instead, then every password there is gets refused, and another one is made. Linked apps are without the database until they have been deployed again, which starts right after.':
    "Le changement attend la fin d'une sauvegarde, et l'ancien mot de passe marche encore. La sauvegarde est annulée à la place, puis tous les mots de passe existants sont refusés, et un autre est créé. Les applications liées sont sans la base jusqu'à leur redéploiement, qui commence juste après.",
  'The backup under way is being cancelled. The old password works until its server has stopped it, 15 minutes at most.':
    "La sauvegarde en cours est en train d'être annulée. L'ancien mot de passe marche jusqu'à ce que son serveur l'ait arrêtée, 15 minutes au plus.",
  'The change of the password waits for the end of the backup under way.':
    'Le changement de mot de passe attend la fin de la sauvegarde en cours.',
  'A collection was renamed during the backup, as an aggregation that ends with $out does, and the backup could not go on.':
    "Une collection a été renommée pendant la sauvegarde, comme le fait une agrégation qui finit par $out, et la sauvegarde n'a pas pu continuer.",
  'The backup lasted longer than the database keeps its latest changes, so it could not end at one instant. Back it up when less is written to it, or use a database with a larger disk.':
    "La sauvegarde a duré plus longtemps que la base ne garde ses derniers changements, et n'a donc pas pu finir à un instant précis. Sauvegardez-la quand elle reçoit moins d'écritures, ou utilisez une base avec un plus grand disque.",
  'The restored data does not have as many collections as the backup recorded.':
    "Les données restaurées n'ont pas autant de collections que la sauvegarde en avait noté.",
  'The restored database did not answer when its collections were counted.':
    "La base restaurée n'a pas répondu quand ses collections ont été comptées.",
  'It came back. How many collections it should have was not recorded, so nothing was compared.':
    "Elle est revenue. Le nombre de collections qu'elle devrait avoir n'a pas été noté, rien n'a donc été comparé.",
  'A backup of this engine only comes back in the version that made it.':
    "Une sauvegarde de ce moteur ne revient que dans la version qui l'a faite.",
  'its processor lacks AVX, or ARMv8.2-A, which this engine needs':
    "son processeur n'a pas AVX, ou ARMv8.2-A, dont ce moteur a besoin",
  'this engine does not start on its kernel: start the server on another one':
    'ce moteur ne démarre pas sur son noyau : démarrez le serveur sur un autre',
  'its agent is too old to run databases':
    'son agent est trop ancien pour faire tourner des bases : mettez-le à jour',
  'Its certificates are revoked and its agent is disconnected.':
    'Ses certificats sont révoqués et son agent est déconnecté.',
  'The volumes it stores have changed since you opened this. Read the list again, then type its name.':
    "Les volumes qu'il stocke ont changé depuis que vous avez ouvert cette confirmation. Relisez la liste, puis tapez son nom.",
  'The volumes it stores could not be read, so it is not removed yet.':
    "Les volumes qu'il stocke n'ont pas pu être lus : il n'est donc pas encore retiré.",
  'It stores more volumes than can be listed here. Delete those that nothing uses any more, then remove it.':
    "Il stocke plus de volumes qu'il n'est possible d'en lister ici. Supprimez ceux que plus rien n'utilise, puis retirez-le.",
  'These volumes stay on its disk, out of reach of Shipkeep. Copy what you need before you remove it:':
    'Ces volumes restent sur son disque, hors de portée de Shipkeep. Copiez ce dont vous avez besoin avant de le retirer :',
  'Reading the volumes it stores…': "Lecture des volumes qu'il stocke…",
  'Its certificates are revoked and its agent is disconnected. Its stateless instances are rescheduled elsewhere. Irreversible action: type':
    'Ses certificats sont révoqués et son agent est déconnecté. Ses instances sans état sont replacées ailleurs. Action irréversible : tapez',
  'Its container was not removed': "Son conteneur n'a pas été supprimé",
  'Its container was not stopped': "Son conteneur n'a pas été arrêté",
  'Its data on {server} is deleted for good: Shipkeep keeps no copy of it.':
    "Ses données sur {server} sont supprimées pour de bon : Shipkeep n'en garde aucune copie.",
  'its deployment failed': 'son déploiement a échoué',
  'Its password is made for it and never shown: the applications that refer to it receive it.':
    "Son mot de passe est créé pour elle et jamais affiché : les applications qui l'utilisent le reçoivent.",
  'its processor is neither amd64 nor arm64': "son processeur n'est ni amd64 ni arm64",
  'Its releases, deployments and domains are deleted with it. The audit log is kept.':
    "Ses versions, ses déploiements et ses domaines sont supprimés avec elle. Le journal d'audit est conservé.",
  'Its routes and replicas are removed, and their room on the servers is freed. Releases and history are kept; deploying starts it again.':
    "Ses routes et ses répliques sont retirées, et leur place sur les serveurs est libérée. Les versions et l'historique sont conservés ; un déploiement la redémarre.",
  'JSON documents, flexible schema.': 'Documents JSON, schéma souple.',
  'Join token': "Jeton d'adhésion",
  'Keep it': 'Le garder',
  'Keep it out of your shell history.': "Gardez-le hors de l'historique du shell.",
  'Keep it running': 'La laisser tourner',
  'Keep the application': "Garder l'application",
  'Keep these somewhere safe outside Shipkeep. They are shown only once and stay here until you confirm you saved them or leave this page.':
    "Gardez-les en lieu sûr, hors de Shipkeep. Ils ne sont affichés qu'une fois et restent ici jusqu'à ce que vous confirmiez les avoir enregistrés ou que vous quittiez cette page.",
  Language: 'Langue',
  'Last backup': 'Dernière sauvegarde',
  'Last deployment': 'Dernier déploiement',
  'Last heartbeat': 'Dernier heartbeat',
  'Last used:': 'Dernier usage :',
  'Latest version loaded. Your draft is unchanged; review it against the latest version.':
    'Dernière version chargée. Votre brouillon est inchangé ; vérifiez-le par rapport à cette version.',
  Limits: 'Limites',
  'Linked apps': 'Apps liées',
  'Linked apps will lose their connection.': 'Les apps liées perdront leur connexion.',
  'Load latest version': 'Charger la dernière version',
  'Load older actions': 'Charger les plus anciennes',
  Newer: 'Plus récents',
  Older: 'Plus anciens',
  'Page {page}': 'Page {page}',
  'Pages of events': 'Pages des événements',
  "People's changes": 'Changements des personnes',
  Everything: 'Tout',
  'What members and their API tokens did.': "Ce que les membres et leurs jetons d'API ont fait.",
  'With what agents and Shipkeep itself did.':
    'Avec ce que les agents et Shipkeep lui-même ont fait.',
  'Nobody has changed anything here yet. Everything shows what agents and Shipkeep did.':
    "Personne n'a encore rien changé ici. Tout montre ce que les agents et Shipkeep ont fait.",
  'This page of events could not be loaded.': "Cette page d'événements n'a pas pu être chargée.",
  'Load tokens again': 'Recharger les jetons',
  'Loading API tokens…': "Chargement des jetons d'API…",
  'Loading access…': 'Chargement des accès…',
  'Loading secrets…': 'Chargement des secrets…',
  'Loading tokens…': 'Chargement des jetons…',
  'Loading…': 'Chargement…',
  Logs: 'Logs',
  'Lost your device?': 'Appareil perdu ?',
  'Lowercase letters, digits and hyphens. Used in URLs.':
    'Minuscules, chiffres et tirets. Utilisé dans les URL.',
  'Lowercase, such as application.': 'En minuscules, par exemple application.',
  Manage: 'Gérer',
  'Manage →': 'Gérer →',
  'Managed database · encrypted backups': 'Base gérée · sauvegardes chiffrées',
  'Measured by the agents every 30 seconds, kept for 30 days.':
    'Mesurées par les agents toutes les 30 secondes, conservées 30 jours.',
  Member: 'Membre',
  'Member added.': 'Membre ajouté.',
  'Member removed.': 'Membre retiré.',
  Members: 'Membres',
  'Members & access': 'Membres et accès',
  Memory: 'Mémoire',
  'Metrics could not be read. They are tried again in 30 seconds.':
    "Les métriques n'ont pas pu être lues. Nouvel essai dans 30 secondes.",
  Metrics: 'Métriques',
  Mon: 'lun.',
  'Coming soon: its replicas without volumes move to healthy servers by themselves.':
    'Bientôt : ses réplicas sans volume passeront seuls sur des serveurs en bonne santé.',
  Name: 'Nom',
  'Name and use': 'Nom et usage',
  Network: 'Réseau',
  Never: 'Jamais',
  'Network in · out dashed': 'Réseau entrant · sortant en pointillé',
  'New application': 'Nouvelle application',
  'New environment': 'Nouvel environnement',
  'New organization': 'Nouvelle organisation',
  'New password': 'Nouveau mot de passe',
  'New project': 'Nouveau projet',
  'New resource': 'Nouvelle ressource',
  'New role': 'Nouveau rôle',
  Next: 'Suivant',
  'No API tokens yet. Create one when a script or tool needs access.':
    "Aucun jeton d'API. Créez-en un quand un script ou un outil a besoin d'un accès.",
  'No account yet?': 'Pas encore de compte ?',
  'No agent action yet. They appear here once a deployment runs.':
    "Aucune action de l'agent pour l'instant. Elles apparaissent ici dès qu'un déploiement s'exécute.",
  'No application yet': 'Aucune application',
  'No authenticator on this account? Then the email or password was wrong: go back to sign in.':
    "Pas d'application d'authentification sur ce compte ? Alors l'e-mail ou le mot de passe était faux : revenez à la connexion.",
  'No configuration changes to save.': 'Aucun changement de configuration à enregistrer.',
  'No data for this period yet.': 'Pas encore de données sur cette période.',
  'No deployment yet.': 'Aucun déploiement.',
  'No environment yet': 'Aucun environnement',
  'No environment yet.': 'Aucun environnement.',
  'No event yet.': 'Aucun événement.',
  'No events match these filters.': 'Aucun événement ne correspond à ces filtres.',
  'No heartbeat for {s} s': 'Plus de heartbeat depuis {s} s',
  'No instance running yet.': 'Aucune instance en marche.',
  'No project yet': 'Aucun projet',
  'No project yet.': 'Aucun projet.',
  'No requests measured in this period yet.': 'Aucune requête mesurée sur cette période.',
  'No role is selected.': 'Aucun rôle sélectionné.',
  'No secrets yet.': 'Aucun secret.',
  'No server can run this database:': 'Aucun serveur ne peut faire tourner cette base :',
  'No server connected yet': 'Aucun serveur connecté',
  'No server connected yet. Deployments cannot run until one is.':
    'Aucun serveur connecté. Les déploiements ne peuvent pas tourner sans lui.',
  'No server runs databases yet: add one first.':
    "Aucun serveur ne fait encore tourner de bases : ajoutez-en un d'abord.",
  'no space left on the server': "il n'y a plus de place sur le serveur",
  'No token is selected.': 'Aucun jeton sélectionné.',
  'No token is tied to this project. Create one from your account security page.':
    "Aucun jeton n'est lié à ce projet. Créez-en un depuis la page de sécurité de votre compte.",
  'none yet': "aucune pour l'instant",
  'Not deployed yet.': 'Pas encore déployée.',
  'Not enabled': 'Non activé',
  'not enough free CPU': 'pas assez de CPU libre',
  'not enough free disk space, beside what its volumes may still take':
    'pas assez de disque libre, en plus de ce que ses volumes peuvent encore prendre',
  'not enough free memory': 'pas assez de mémoire libre',
  'nothing any more': 'plus rien',
  'Nothing has been recorded in this organization yet.':
    "Rien n'a encore été enregistré dans cette organisation.",
  'Nothing matches.': 'Aucun résultat.',
  'Nothing needs attention.': 'Rien à signaler.',
  'Nothing received?': 'Rien reçu ?',
  'Nothing was undone: its data, its address and its server are kept. Starting it tries again from there.':
    "Rien n'a été défait : ses données, son adresse et son serveur sont conservés. La démarrer reprend à partir de là.",
  Oct: 'oct.',
  'Oct {day}': '{day} oct.',
  'Only admins see the audit log.': "Seuls les admins voient le journal d'audit.",
  'Only image applications are supported.':
    "Seules les applications à partir d'une image sont prises en charge.",
  'Only my account profile': 'Seulement le profil de mon compte',
  'Only organization owners and administrators have access for now.':
    "Pour l'instant, seuls les propriétaires et administrateurs de l'organisation y ont accès.",
  'Open a pull request': 'Ouvrir une pull request',
  'Open alerts': 'Alertes ouvertes',
  'Open menu': 'Ouvrir le menu',
  Operations: 'Opérations',
  Organization: 'Organisation',
  Organizations: 'Organisations',
  Origin: 'Origine',
  'Outbound mTLS · no SSH key stored': 'mTLS sortant · aucune clé SSH stockée',
  Overview: "Vue d'ensemble",
  Owner: 'Propriétaire',
  'Page {n}': 'Page {n}',
  Password: 'Mot de passe',
  'Paste the code from the email': 'Collez le code reçu par e-mail',
  'Paste the code from the email we sent you, then confirm with your password.':
    "Collez le code de l'e-mail envoyé, puis confirmez avec votre mot de passe.",
  'Paste the complete 43-character code from your email.':
    'Collez le code complet de 43 caractères reçu par e-mail.',
  'Paste the file': 'Coller le fichier',
  'Paste the file. Only image applications can be created for now.':
    "Collez le fichier. Seules les applications depuis une image peuvent être créées pour l'instant.",
  'Paste the file: Shipkeep creates the application with its domains and secrets.':
    "Collez le fichier : Shipkeep crée l'application avec ses domaines et ses secrets.",
  Path: 'Chemin',
  Peer: 'Pair',
  'Per replica. Placement takes it into account when choosing a server.':
    'Par réplique. Le placement en tient compte pour choisir un serveur.',
  Period: 'Période',
  Permissions: 'Permissions',
  'Persistent storage': 'Stockage persistant',
  Placement: 'Placement',
  Platform: 'Plateforme',
  'Point each domain at a public address of a server running this application. Administrators set these addresses on the Servers page. Certificates are issued automatically once it answers on ports 80 and 443, and renewed about 30 days before they expire. The certificate shown is the one that expires first among the servers.':
    "Faites pointer chaque domaine vers une adresse publique d'un serveur qui fait tourner l'application. Les administrateurs renseignent ces adresses dans la page Serveurs. Les certificats sont émis automatiquement dès qu'il répond sur les ports 80 et 443, puis renouvelés environ 30 jours avant leur expiration. Le certificat affiché est celui qui expire le premier parmi les serveurs.",
  'Points at': 'Pointe vers',
  'To do': 'À faire',
  Unknown: 'Inconnu',
  '{name} · you are {role}': '{name} · vous êtes {role}',
  'You keep administering the organization. Your session is renewed, and theirs ends: they sign in again as an owner.':
    "Vous continuez d'administrer l'organisation. Votre session est renouvelée et la sienne prend fin : la personne se reconnecte en tant que propriétaire.",
  '{n} days left': '{n} jours restants',
  'expires in {n} days': 'expire dans {n} jours',
  'expires today': "expire aujourd'hui",
  'expires tomorrow': 'expire demain',
  'no recent reading': 'aucune lecture récente',
  'not encrypted': 'non chiffrée',
  'renewal late, {n} days left': 'renouvellement en retard, {n} jours restants',
  Preview: 'Preview',
  Previous: 'Précédent',
  'Previous images stay ready. Rolling back rebuilds nothing.':
    'Les images précédentes restent prêtes. Revenir ne reconstruit rien.',
  Profile: 'Profil',
  Project: 'Projet',
  'Project API tokens': "Jetons d'API du projet",
  "Project administrators can then see and revoke it, and it is deleted with the project. You need to manage the project's members to do this.":
    'Les administrateurs du projet peuvent alors le voir et le révoquer, et il est supprimé avec le projet. Il vous faut le droit de gérer les membres du projet pour cela.',
  'Project sections': 'Sections du projet',
  'Project · env.': 'Projet · env.',
  Projects: 'Projets',
  Protected: 'Protégé',
  'Protected: only administrators deploy and set secrets':
    'Protégé : seuls les administrateurs déploient et gèrent les secrets',
  'Protected: only administrators deploy here and set its secrets.':
    'Protégé : seuls les administrateurs y déploient et y définissent les secrets.',
  Provider: 'Fournisseur',
  'Public access': 'Accès public',
  'Public address': 'Adresse publique',
  'Public addresses': 'Adresses publiques',
  'Public addresses of {name}': 'Adresses publiques de {name}',
  Queued: 'En file',
  'Read account profile': 'Lire le profil du compte',
  'Read and export the audit log': "Lire et exporter le journal d'audit",
  'Read environments, applications and deployments':
    'Lire les environnements, applications et déploiements',
  'Read projects': 'Lire les projets',
  'Read the organization': "Lire l'organisation",
  'Table of the recent deployments': 'Tableau des déploiements récents',
  'Recent deployments': 'Déploiements récents',
  'Recovery code': 'Code de récupération',
  'Recovery codes': 'Codes de récupération',
  Redirect: 'Redirection',
  'Reduced motion': 'Animations réduites',
  'Refresh tokens': 'Actualiser les jetons',
  Region: 'Région',
  Registries: 'Registres',
  Registry: 'Registre',
  'Relational database for the web and everyday use.':
    'Relationnelle pour le web et les usages courants.',
  'Relational, SQL standard and extensible.': 'Relationnelle, standard SQL et extensible.',
  Release: 'Version',
  'Release command': 'Commande de release',
  Releases: 'Versions',
  Reload: 'Recharger',
  'Remembered it?': 'Vous vous en souvenez ?',
  Remove: 'Retirer',
  'Remove member': 'Retirer le membre',
  'Remove role': 'Retirer le rôle',
  'Remove role of {email}': 'Retirer le rôle de {email}',
  'Remove servers': 'Retirer des serveurs',
  'Delete databases and their data': 'Supprimer des bases de données et leurs données',
  'Delete volumes and their data': 'Supprimer des volumes et leurs données',
  'Remove the server': 'Retirer le serveur',
  'Remove {email}': 'Retirer {email}',
  'Remove {name}': 'Retirer {name}',
  'Removing…': 'Retrait…',
  'Replace recovery codes': 'Remplacer les codes de récupération',
  Replicas: 'Répliques',
  Repository: 'Dépôt',
  'Repository build': 'Build depuis un dépôt',
  Requests: 'Requêtes',
  'Requests served · all apps': 'Requêtes servies · toutes apps',
  'Requests · 5xx in red': 'Requêtes · 5xx en rouge',
  'Requests measured in the last minutes are charted at the next step.':
    'Les requêtes des dernières minutes apparaissent au prochain pas du graphique.',
  'Resend code': 'Renvoyer le code',
  'Resend the code': 'Renvoyer le code',
  Resource: 'Ressource',
  'Resource limits': 'Limites de ressources',
  'Response time · mean': 'Temps de réponse · moyen',
  Resources: 'Ressources',
  Restart: 'Redémarrer',
  Restore: 'Restaurer',
  'Restore in place': 'Restaurer en place',
  Result: 'Résultat',
  Retention: 'Rétention',
  Retry: 'Réessayer',
  'Review changes': 'Vérifier les changements',
  Revoke: 'Révoquer',
  'Revoke API token': "Révoquer le jeton d'API",
  'Revoke an API token': "Révoquer un jeton d'API",
  'Revoke token': 'Révoquer le jeton',
  'Revoke token {name}': 'Révoquer le jeton {name}',
  Revoked: 'Révoqué',
  Role: 'Rôle',
  'Role changed.': 'Rôle modifié.',
  'Role given.': 'Rôle attribué.',
  'Role removed.': 'Rôle retiré.',
  Roles: 'Rôles',
  'Roles per organization and per project. Changing a role or removing someone ends their sessions and invalidates their API tokens.':
    "Rôles par organisation et par projet. Changer un rôle ou retirer quelqu'un ferme ses sessions et invalide ses jetons d'API.",
  'Roles per organization, per project and per environment. Protected environments accept administrators only.':
    "Rôles par organisation, par projet et par environnement. Les environnements protégés n'acceptent que les administrateurs.",
  'Roles per project': 'Rôles par projet',
  'Roll back': 'Revenir',
  'Roll back to {release}': 'Revenir à {release}',
  Rollback: 'Retour arrière',
  "Rolling back deploys that version's image and configuration again, without its release command. Database migrations are not undone.":
    'Revenir à une version redéploie son image et sa configuration, sans sa commande de release. Les migrations de base de données ne sont pas annulées.',
  'Room for data': 'Place pour les données',
  'Rootless BuildKit': 'BuildKit rootless',
  'Routes and replicas removed': 'Routes et répliques retirées',
  Run: 'Exécution',
  'Running digest': 'Empreinte en service',
  Runs: 'Exécutions',
  'Runs once before switchover': 'Exécutée une fois avant la bascule',
  'S3 storage': 'Stockage S3',
  'Same configuration.': 'Configuration identique.',
  Sat: 'sam.',
  Save: 'Enregistrer',
  'Save addresses': 'Enregistrer les adresses',
  'Save configuration': 'Enregistrer la configuration',
  'Save settings': 'Enregistrer les réglages',
  'Save this token before leaving. It is shown only once and cannot be viewed here again after you close this display or leave this page.':
    "Enregistrez ce jeton avant de partir. Il n'est affiché qu'une fois et ne pourra plus être consulté ici une fois cet affichage fermé ou cette page quittée.",
  'Save your API token': "Enregistrez votre jeton d'API",
  'Save your recovery codes': 'Enregistrez vos codes de récupération',
  'Saved.': 'Enregistré.',
  'Saving…': 'Enregistrement…',
  Schedule: 'Horaire',
  Scope: 'Portée',
  'Scroll horizontally to see all columns, including token actions.':
    'Faites défiler horizontalement pour voir toutes les colonnes, y compris les actions sur les jetons.',
  Search: 'Rechercher',
  Secrets: 'Secrets',
  Security: 'Sécurité',
  'Security settings changed': 'Réglages de sécurité modifiés',
  'Send code': 'Envoyer le code',
  Server: 'Serveur',
  'Server name': 'Nom du serveur',
  Servers: 'Serveurs',
  'Servers ready': 'Serveurs prêts',
  'Servers run the agent and host your applications. None accepts an inbound connection from the panel.':
    "Les serveurs font tourner l'agent et hébergent vos applications. Aucun ne reçoit de connexion du panneau.",
  'Servers run the agent and host your applications. None accepts connections from the panel.':
    "Les serveurs font tourner l'agent et hébergent vos applications. Aucun ne reçoit de connexion du panneau.",
  'Session recorded in the audit log. The terminal goes through the agent: no SSH port is open.':
    "Session enregistrée au journal d'audit. Le terminal passe par l'agent : aucun port SSH n'est ouvert.",
  Set: 'Définir',
  'Set and remove secrets': 'Définir et retirer des secrets',
  'Set secret': 'Définir le secret',
  'Set up two-factor authentication': 'Configurer la double authentification',
  'Set up your authenticator': "Configurez votre application d'authentification",
  Settings: 'Réglages',
  'Settings saved.': 'Réglages enregistrés.',
  'Shipkeep agent': 'Agent shipkeep',
  'Shipkeep home': 'Accueil Shipkeep',
  'Show changes': 'Afficher les changements',
  'Show changes in release {n}': 'Afficher les changements de la version {n}',
  'Show more members': 'Afficher plus de membres',
  'Show more people': 'Afficher plus de personnes',
  'Show more tokens': 'Afficher plus de jetons',
  'Show password': 'Afficher le mot de passe',
  'Sign in': 'Se connecter',
  'Sign in to manage your account security.':
    'Connectez-vous pour gérer la sécurité de votre compte.',
  'Sign in to see your organizations.': 'Connectez-vous pour voir vos organisations.',
  'Sign in to your control plane.': 'Connectez-vous à votre plan de contrôle.',
  'Sign out': 'Se déconnecter',
  'Sign-in with {provider} is coming. Use your email and password for now.':
    "La connexion avec {provider} arrive. Utilisez votre e-mail et votre mot de passe pour l'instant.",
  'Signing out…': 'Déconnexion…',
  Size: 'Taille',
  'Skip to content': 'Aller au contenu',
  Source: 'Source',
  Spread: 'Répartition',
  'stale lease epoch': 'le serveur a changé de bail entre-temps',
  'Start again': 'Recommencer',
  'Start command': 'Commande de démarrage',
  'Start period': 'Délai de démarrage',
  'Starting…': 'Démarrage…',
  State: 'État',
  Status: 'Statut',
  Stop: 'Arrêter',
  'Stop it first: an application is deleted only when nothing of it runs.':
    "Arrêtez-la d'abord : une application n'est supprimée que lorsque plus rien d'elle ne tourne.",
  'Stop it now': "L'arrêter maintenant",
  'Stop of {release}': 'Arrêt de {release}',
  Start: 'Démarrer',
  'Start the application': "Démarrer l'application",
  'Start {release}': 'Démarrer {release}',
  'Stop the application': "Arrêter l'application",
  'Maintenance shows visitors a page while the replicas keep running. Stopping frees the servers and keeps everything else. Deleting cannot be undone.':
    'La maintenance montre une page aux visiteurs pendant que les répliques continuent de tourner. Arrêter libère les serveurs et conserve tout le reste. Supprimer est irréversible.',
  'Stop the database': 'Arrêter la base',
  'Stopping…': 'Arrêt…',
  Storage: 'Stockage',
  Stream: 'Flux',
  Summary: 'Résumé',
  Sun: 'dim.',
  Switchover: 'Bascule',
  System: 'Système',
  Target: 'Cible',
  'Target ID': 'ID de la cible',
  'Target type': 'Type de cible',
  'The API token has been revoked.': "Le jeton d'API a été révoqué.",
  'The IPv4 and IPv6 addresses visitors reach this server on, one per line, at most {n}. The application page compares each domain with them.':
    "Les adresses IPv4 et IPv6 par lesquelles les visiteurs joignent ce serveur, une par ligne, {n} au plus. La page de l'application compare chaque domaine avec elles.",
  'The account must already exist and have a verified email.':
    'Le compte doit déjà exister, avec un e-mail vérifié.',
  'The agent calls the control plane over outbound mTLS. No inbound port, no SSH key.':
    "L'agent appelle le plan de contrôle en mTLS sortant. Aucun port entrant, aucune clé SSH.",
  'The application name cannot be changed.': "Le nom de l'application ne peut pas être modifié.",
  'The closed list of typed actions agents ran for this app. No free-form shell commands.':
    "La liste fermée d'actions typées que les agents ont exécutées pour cette app. Aucune commande shell libre.",
  'The configuration changed since you opened it. Your draft has been kept.':
    "La configuration a changé depuis que vous l'avez ouverte. Votre brouillon a été conservé.",
  'The configuration exceeds 64 KiB.': 'La configuration dépasse 64 Kio.',
  'The configuration is invalid:': 'La configuration est invalide :',
  'The configuration of this application. Saving checks it against the schema and against changes made meanwhile.':
    "La configuration de cette application. L'enregistrement la vérifie contre le schéma et contre les changements faits entre-temps.",
  'The export holds the most recent 10,000 events. Narrow the period to export older ones.':
    "L'export contient les 10 000 événements les plus récents. Réduisez la période pour exporter les plus anciens.",
  'The lease expires: the server is down.': 'Le bail expire : le serveur est hors service.',
  'The lease expires: the server is down. Stateless instances are rescheduled onto healthy servers.':
    'Le bail expire : le serveur est down. Les instances sans état sont replacées sur les serveurs sains.',
  'The previous release keeps serving': "L'ancienne version sert toujours",
  'The previous result is uncertain. Start again before submitting a new request.':
    "Le résultat précédent est incertain. Recommencez avant d'envoyer une nouvelle demande.",
  'The server could not pull the image: it could not reach the registry.':
    "Le serveur n'a pas pu récupérer l'image : il n'a pas pu joindre le registre.",
  "The server could not pull the image: it does not trust the registry's certificate.":
    "Le serveur n'a pas pu récupérer l'image : il ne reconnaît pas le certificat du registre.",
  'The server did not create the container: the image declares a volume that the configuration does not mount, and with run.read_only_root Docker would give it an unbounded anonymous volume. Declare that path under volumes, or turn off run.read_only_root.':
    "Le serveur n'a pas créé le conteneur : l'image déclare un volume que la configuration ne monte pas, et avec run.read_only_root Docker lui donnerait un volume anonyme sans limite. Déclarez ce chemin sous volumes, ou désactivez run.read_only_root.",
  'A volume of this application is being deleted, as it was asked. Nothing was started. Deploy again once it is gone, to start with a new one.':
    "Un volume de cette application est en cours de suppression, comme demandé. Rien n'a été démarré. Déployez à nouveau une fois qu'il a disparu, pour démarrer avec un nouveau volume.",
  'The server no longer has a volume of this application that it made before: its disk was replaced, or the volume was removed there. Nothing was stopped and nothing was started, since the application would start without its data. Restore the disk of that server, or give the volume another name in the configuration to start with it empty.':
    "Le serveur n'a plus un volume de cette application, qu'il avait pourtant créé : son disque a été remplacé, ou le volume y a été supprimé. Rien n'a été arrêté et rien n'a été démarré, car l'application démarrerait sans ses données. Restaurez le disque de ce serveur, ou donnez un autre nom au volume dans la configuration pour démarrer avec un volume vide.",
  'The server did not create the container: another container already has its name. After a restore from an older backup, it is likely the container of a deployment that the backup does not know, and each such deployment makes one more attempt fail: deploy again until one succeeds. That container then shows as untracked on the page of its server, where it can be removed once you have checked that it is no longer needed.':
    "Le serveur n'a pas créé le conteneur : un autre conteneur porte déjà son nom. Après la restauration d'une sauvegarde plus ancienne, c'est sans doute le conteneur d'un déploiement que la sauvegarde ne connaît pas, et chacun de ces déploiements fait échouer une tentative de plus : redéployez jusqu'à ce qu'une tentative réussisse. Ce conteneur apparaît ensuite comme non suivi sur la page de son serveur, où il peut être supprimé une fois vérifié qu'il ne sert plus.",
  "The server's disk has no room for the build: applications and databases come first. Free some space on that server, or choose another one, then deploy again.":
    "Le disque du serveur n'a pas de place pour le build : les applications et les bases de données passent d'abord. Libérez de l'espace sur ce serveur, ou choisissez-en un autre, puis déployez de nouveau.",
  "The server's builder does not answer. To add it, run the installer that set up the server again with --migrate yes: on a server, the command of its Servers page; on the machine of the control plane, the control plane's installer (docs/INSTALL.md, Upgrade). Otherwise, inspect journalctl -u shipkeep-build on that server.":
    "Le builder du serveur ne répond pas. Pour l'ajouter, relancez avec --migrate yes l'installeur qui a mis le serveur en place : sur un serveur, la commande de sa page Serveurs ; sur la machine du plan de contrôle, l'installeur du plan de contrôle (docs/INSTALL.md, Upgrade). Sinon, consultez journalctl -u shipkeep-build sur ce serveur.",
  "The server refused to pull the image: its Docker daemon does not go through Shipkeep's egress proxy, which keeps a registry from reaching the server's own network. Run the server installer again with --migrate yes to restore it.":
    "Le serveur a refusé de récupérer l'image : son démon Docker ne passe pas par le proxy de sortie de Shipkeep, qui empêche un registre d'atteindre le réseau du serveur lui-même. Relancez l'installeur du serveur avec --migrate yes pour le rétablir.",
  'The server could not pull the image: its disk is full.':
    "Le serveur n'a pas pu récupérer l'image : son disque est plein.",
  'The server could not pull the image: the registry answered with an error of its own. Try again in a few minutes.':
    "Le serveur n'a pas pu récupérer l'image : le registre a répondu par une erreur de son côté. Réessayez dans quelques minutes.",
  'The server could not pull the image: the registry limits how many pulls it accepts, and this server reached the limit. Wait, then try again.':
    "Le serveur n'a pas pu récupérer l'image : le registre limite le nombre de téléchargements qu'il accepte, et ce serveur a atteint la limite. Attendez, puis réessayez.",
  'The server could not pull the image: the registry does not have it.':
    "Le serveur n'a pas pu récupérer l'image : le registre ne l'a pas.",
  'The server could not pull the image: the registry refused it. The image is private, the stored credentials are wrong, or it does not exist.':
    "Le serveur n'a pas pu récupérer l'image : le registre l'a refusée. L'image est privée, les identifiants enregistrés sont faux, ou elle n'existe pas.",
  'The service is temporarily unavailable. Try again shortly.':
    'Le service est momentanément indisponible. Réessayez bientôt.',
  'The token has been revoked.': 'Le jeton a été révoqué.',
  Theme: 'Thème',
  'Then create your organization, or join one when a member adds you.':
    'Créez ensuite votre organisation, ou rejoignez-en une quand un membre vous ajoute.',
  'There are no more tokens on this page.': "Il n'y a plus de jetons sur cette page.",
  'These credentials changed in the meantime. The list is up to date: try again.':
    'Ces identifiants ont changé entre-temps. La liste est à jour : réessayez.',
  'They keep the role {role} they inherit.': 'La personne garde le rôle {role} dont elle hérite.',
  'They lose access here.': "La personne perd l'accès ici.",
  'They must already be a member of the organization.':
    "La personne doit déjà être membre de l'organisation.",
  'This account is suspended by the operator of this installation. Reason: abuse.':
    "Ce compte est suspendu par l'opérateur de cette installation. Raison : abuse.",
  'This account is suspended by the operator of this installation. Reason: legal.':
    "Ce compte est suspendu par l'opérateur de cette installation. Raison : legal.",
  'This account is suspended by the operator of this installation. Reason: request.':
    "Ce compte est suspendu par l'opérateur de cette installation. Raison : request.",
  'This account is suspended by the operator of this installation. Reason: security.':
    "Ce compte est suspendu par l'opérateur de cette installation. Raison : security.",
  'This account is suspended by the operator of this installation. Reason: terms.':
    "Ce compte est suspendu par l'opérateur de cette installation. Raison : terms.",
  'This account is suspended by the operator of this installation.':
    "Ce compte est suspendu par l'opérateur de cette installation.",
  'This action is not permitted for your account.':
    "Cette action n'est pas autorisée pour votre compte.",
  'This application could not be loaded.': "Cette application n'a pas pu être chargée.",
  'This cannot be undone. Type its name to confirm:':
    'Action irréversible. Tapez son nom pour confirmer :',
  'This change signs out other sessions and invalidates existing API tokens.':
    "Ce changement ferme les autres sessions et invalide les jetons d'API existants.",
  'This environment could not be loaded.': "Cet environnement n'a pas pu être chargé.",
  'This expiry is too close. Cancel and start a new token request.':
    'Cette expiration est trop proche. Annulez et recommencez la demande de jeton.',
  'These figures cover part of the environments you can read.':
    'Ces chiffres couvrent une partie des environnements que vous pouvez lire.',
  'This installation keeps no metrics: its control plane has no metrics store.':
    "Cette installation ne conserve aucune métrique : son plan de contrôle n'a pas de stockage de métriques.",
  'This installation sends no email': "Cette installation n'envoie pas d'e-mail",
  'This installation sends no email: its administrator creates accounts and resets passwords.':
    "Cette installation n'envoie pas d'e-mail : son administrateur crée les comptes et réinitialise les mots de passe.",
  'This is not a registry host. Write a host and an optional port, like ghcr.io or registry.example.com:5000.':
    "Ce n'est pas un hôte de registre. Écrivez un hôte et un port facultatif, comme ghcr.io ou registry.example.com:5000.",
  'This item is no longer available.': "Cet élément n'est plus disponible.",
  'This list could not be loaded.': "Cette liste n'a pas pu être chargée.",
  'This must be after the start.': 'Doit être après le début.',
  'This organization already stores credentials for 100 registries. Remove one first.':
    "Cette organisation enregistre déjà des identifiants pour 100 registres. Retirez-en un d'abord.",
  'This organization could not be loaded.': "Cette organisation n'a pas pu être chargée.",
  'This organization is not available to your account, or it no longer exists.':
    "Cette organisation n'est pas accessible à votre compte, ou n'existe plus.",
  'This organization is suspended by the operator of this installation. Its applications keep running; it can be read, exported and deleted, and nothing else.':
    "Cette organisation est suspendue par l'opérateur de cette installation. Ses applications continuent de tourner ; on peut la consulter, l'exporter et la supprimer, rien d'autre.",
  'This organization is suspended by the operator of this installation. Reason: abuse. Its applications keep running; it can be read, exported and deleted, and nothing else.':
    "Cette organisation est suspendue par l'opérateur de cette installation. Raison : abuse. Ses applications continuent de tourner ; on peut la consulter, l'exporter et la supprimer, rien d'autre.",
  'This organization is suspended by the operator of this installation. Reason: legal. Its applications keep running; it can be read, exported and deleted, and nothing else.':
    "Cette organisation est suspendue par l'opérateur de cette installation. Raison : legal. Ses applications continuent de tourner ; on peut la consulter, l'exporter et la supprimer, rien d'autre.",
  'This organization is suspended by the operator of this installation. Reason: request. Its applications keep running; it can be read, exported and deleted, and nothing else.':
    "Cette organisation est suspendue par l'opérateur de cette installation. Raison : request. Ses applications continuent de tourner ; on peut la consulter, l'exporter et la supprimer, rien d'autre.",
  'This organization is suspended by the operator of this installation. Reason: security. Its applications keep running; it can be read, exported and deleted, and nothing else.':
    "Cette organisation est suspendue par l'opérateur de cette installation. Raison : security. Ses applications continuent de tourner ; on peut la consulter, l'exporter et la supprimer, rien d'autre.",
  'This organization is suspended by the operator of this installation. Reason: terms. Its applications keep running; it can be read, exported and deleted, and nothing else.':
    "Cette organisation est suspendue par l'opérateur de cette installation. Raison : terms. Ses applications continuent de tourner ; on peut la consulter, l'exporter et la supprimer, rien d'autre.",
  'This project could not be loaded.': "Ce projet n'a pas pu être chargé.",
  "The registry no longer holds this release's image. The next deployment builds a new one.":
    "Le registre ne contient plus l'image de cette version. Le prochain déploiement en construit une nouvelle.",
  'This request conflicts with the current account state. Reload the page before trying again.':
    "Cette demande entre en conflit avec l'état du compte. Rechargez la page avant de réessayer.",
  'This request could not be completed. Try again shortly.':
    "Cette demande n'a pas pu aboutir. Réessayez bientôt.",
  'This setup has expired. Start setup again.': 'Cette configuration a expiré. Recommencez-la.',
  'This token can only read your account profile.':
    'Ce jeton peut seulement lire le profil de votre compte.',
  'This token is shown once and expires in': "Ce jeton n'est affiché qu'une fois et expire dans",
  'This token is shown only once and expires in':
    "Ce jeton n'est affiché qu'une fois et expire dans",
  Thu: 'jeu.',
  'Tie this token to the project': 'Lier ce jeton au projet',
  'Tied to a project': 'Lié à un projet',
  Time: 'Heure',
  Timeout: 'Délai',
  'To a new database': 'Vers une nouvelle base',
  Token: 'Jeton',
  'Token name': 'Nom du jeton',
  'Token pages': 'Pages de jetons',
  'Too many attempts. Wait before trying again.':
    'Trop de tentatives. Patientez avant de réessayer.',
  Transfer: 'Transférer',
  'Transfer ownership': 'Transférer la propriété',
  'Try again in {s} seconds.': 'Réessayez dans {s} secondes.',
  Tue: 'mar.',
  'Two-factor authentication': 'Double authentification',
  'Two-factor authentication is disabled.': 'La double authentification est désactivée.',
  'Two-factor authentication is enabled.': 'La double authentification est activée.',
  'Two-factor status is unavailable. Check again before making changes.':
    "L'état de la double authentification est indisponible. Vérifiez à nouveau avant toute modification.",
  Type: 'Type',
  'Type this to confirm:': 'Tapez ceci pour confirmer :',
  'Unhealthy after': 'Défaillante après',
  'Unique within the environment': "Unique dans l'environnement",
  Updated: 'Modifié',
  'Use 15–128 characters and remove unsupported characters.':
    'Utilisez 15 à 128 caractères et retirez les caractères non pris en charge.',
  'Use 15–128 characters. Spaces and long passphrases are welcome.':
    '15 à 128 caractères. Les espaces et les longues phrases de passe sont bienvenus.',
  'Use a name between 1 and 64 characters, without invisible characters.':
    'Utilisez un nom de 1 à 64 caractères, sans caractères invisibles.',
  'Use a recovery code': 'Utiliser un code de récupération',
  'Use an account or a token that can only read the images this organization runs.':
    'Utilisez un compte ou un jeton qui peut seulement lire les images que cette organisation exécute.',
  'Used by': 'Utilisé par',
  User: 'Utilisateur',
  'User name': "Nom d'utilisateur",
  Valid: 'Valide',
  Value: 'Valeur',
  'Values are encrypted and can never be read back, only replaced.':
    'Les valeurs sont chiffrées et ne peuvent jamais être relues, seulement remplacées.',
  Variables: 'Variables',
  'Variables and secrets': 'Variables et secrets',
  Verification: 'Vérification',
  'Verification code': 'Code de vérification',
  Verify: 'Vérifier',
  'Verify your email': 'Vérifiez votre e-mail',
  Version: 'Version',
  'View all': 'Tout voir',
  'View all →': 'Tout voir →',
  'Visible to administrators': 'Visible par les administrateurs',
  Volume: 'Volume',
  'volume {name}': 'volume {name}',
  Volumes: 'Volumes',
  'No volume: what a container writes is lost when it is replaced, at the next deployment. Declare volumes: in shipkeep.yml to keep files.':
    "Aucun volume : ce qu'un conteneur écrit est perdu quand il est remplacé, au déploiement suivant. Déclarez volumes: dans shipkeep.yml pour garder des fichiers.",
  'This application keeps files in a volume, so each deployment stops it for a moment: visitors see a maintenance page until the new release is healthy. It then always runs on the same server.':
    "Cette application garde des fichiers dans un volume : chaque déploiement l'arrête donc un moment, et les visiteurs voient une page de maintenance jusqu'à ce que la nouvelle version réponde. Elle tourne ensuite toujours sur le même serveur.",
  "Its files are kept: these volumes stay on their servers, and nothing uses them any more. Delete them from the environment's page once you no longer need them.":
    "Ses fichiers sont conservés : ces volumes restent sur leurs serveurs, et plus rien ne les utilise. Supprimez-les depuis la page de l'environnement quand vous n'en avez plus besoin.",
  'The volumes of this application are on {server}, so it runs only there, and that server cannot take it now: it is not ready.':
    "Les volumes de cette application sont sur {server} : elle ne tourne que là, et ce serveur ne peut pas la prendre maintenant : il n'est pas prêt.",
  'The volumes of this application are on {server}, so it runs only there, and that server cannot take it now: not enough free CPU.':
    'Les volumes de cette application sont sur {server} : elle ne tourne que là, et ce serveur ne peut pas la prendre maintenant : pas assez de CPU libre.',
  'The volumes of this application are on {server}, so it runs only there, and that server cannot take it now: not enough free memory.':
    'Les volumes de cette application sont sur {server} : elle ne tourne que là, et ce serveur ne peut pas la prendre maintenant : pas assez de mémoire libre.',
  'The volumes of this application are on {server}, so it runs only there, and that server cannot take it now: not enough free disk space.':
    "Les volumes de cette application sont sur {server} : elle ne tourne que là, et ce serveur ne peut pas la prendre maintenant : pas assez d'espace disque libre.",
  'The volumes of this application are on {server}, so it runs only there, and that server cannot take it now: scale.placement.nodes does not name it.':
    'Les volumes de cette application sont sur {server} : elle ne tourne que là, et ce serveur ne peut pas la prendre maintenant : scale.placement.nodes ne le nomme pas.',
  'No server can run replica {replica} of {replicas}. {server} does not have enough free CPU: a replica reserves {reserved}, a quarter of its limit, and {left} is left. Lower resources.cpu, or place the application on another server.':
    "Aucun serveur ne peut faire tourner la réplique {replica} sur {replicas}. {server} n'a pas assez de CPU libre : une réplique réserve {reserved}, le quart de sa limite, et il reste {left}. Baissez resources.cpu, ou placez l'application sur un autre serveur.",
  'No server can run replica {replica} of {replicas}. {server} does not have enough free memory: a replica reserves {reserved} and {left} is left. Lower resources.memory, or place the application on another server.':
    "Aucun serveur ne peut faire tourner la réplique {replica} sur {replicas}. {server} n'a pas assez de mémoire libre : une réplique réserve {reserved}, et il reste {left}. Baissez resources.memory, ou placez l'application sur un autre serveur.",
  "No server can run replica {replica} of {replicas}. A replica's limit is {reserved}, above the {left} that {server} has for applications. Lower resources.cpu, or place the application on another server.":
    "Aucun serveur ne peut faire tourner la réplique {replica} sur {replicas}. La limite d'une réplique est de {reserved}, au-dessus de ce que {server} a pour les applications ({left}). Baissez resources.cpu, ou placez l'application sur un autre serveur.",
  'No server can run replica {replica} of {replicas}. {server} has no CPU for applications: its agent reported none, or the control plane keeps all of it.':
    "Aucun serveur ne peut faire tourner la réplique {replica} sur {replicas}. {server} n'a pas de CPU pour les applications : son agent n'en a pas signalé, ou le plan de contrôle garde tout.",
  'No server can run replica {replica} of {replicas}. {server} has no memory for applications: its agent reported none, or the control plane keeps all of it.':
    "Aucun serveur ne peut faire tourner la réplique {replica} sur {replicas}. {server} n'a pas de mémoire pour les applications : son agent n'en a pas signalé, ou le plan de contrôle garde tout.",
  "The agent of {server} is too old for build.target: it would build the Dockerfile's last stage. Upgrade it under Servers, then deploy again.":
    "L'agent de {server} est trop ancien pour build.target : il construirait la dernière étape du Dockerfile. Mettez-le à jour dans Serveurs, puis déployez de nouveau.",
  'The data of this application is on a server that was removed. It was not started on another one, where it would start without that data. To start it empty, give its volumes other names in the configuration.':
    "Les données de cette application sont sur un serveur qui a été retiré. Elle n'a pas été démarrée sur un autre, où elle démarrerait sans ces données. Pour la démarrer vide, donnez d'autres noms à ses volumes dans la configuration.",
  'The volumes of this application are on different servers, so no server can run it with all its data. Remove one of them from the configuration, or give it another name to start with it empty.':
    "Les volumes de cette application sont sur des serveurs différents : aucun ne peut la faire tourner avec toutes ses données. Retirez l'un d'eux de la configuration, ou donnez-lui un autre nom pour qu'il commence vide.",
  'Volumes mounted into containers. An app with a volume stays attached to its server.':
    'Volumes montés dans les conteneurs. Une app avec volume reste attachée à son serveur.',
  "We'll send you a code to choose a new one.":
    'Nous vous envoyons un code pour en choisir un nouveau.',
  Wed: 'mer.',
  'Welcome back': 'Bon retour',
  'Welcome to Shipkeep': 'Bienvenue sur Shipkeep',
  'What is offered depends on the choice above: deploying and secrets need an environment. A token can never do more than you can.':
    'Les permissions proposées dépendent du choix ci-dessus : déployer et gérer les secrets demandent un environnement. Un jeton ne peut jamais faire plus que vous.',
  'Where replicas run. Shipkeep spreads them across servers when it can.':
    'Où tournent les répliques. Shipkeep les répartit sur plusieurs serveurs quand il le peut.',
  'Where replicas run. Shipkeep spreads them across several servers and reschedules them in under 90 s if one goes down.':
    "Où tournent les répliques. Shipkeep les répartit sur plusieurs serveurs et les replace en moins de 90 s si l'un tombe.",
  'Without a heartbeat, the server becomes suspect.': 'Sans heartbeat, le serveur devient suspect.',
  'Without a heartbeat, the server becomes suspect. Routing stops sending it new requests.':
    'Sans heartbeat, le serveur devient suspect. Le routage cesse de lui envoyer de nouvelles requêtes.',
  'Without cutting the linked apps': 'Sans couper les apps liées',
  'Without protection, developers can deploy here, set secrets and open container sessions.':
    'Sans protection, les développeurs peuvent déployer ici, définir des secrets et ouvrir des sessions dans les conteneurs.',
  'Working…': 'En cours…',
  'You are not a member of any organization yet.':
    "Vous n'êtes membre d'aucune organisation pour l'instant.",
  'Your API token has been created.': "Votre jeton d'API a été créé.",
  'Your account will rely on its password alone.':
    'Votre compte ne sera protégé que par son mot de passe.',
  'Your credentials could not be verified.': "Vos identifiants n'ont pas pu être vérifiés.",
  'Your email address is verified. You can sign in.':
    'Votre adresse e-mail est vérifiée. Vous pouvez vous connecter.',
  'Your name': 'Votre nom',
  'Your old recovery codes will stop working.':
    'Vos anciens codes de récupération ne fonctionneront plus.',
  'Your organizations': 'Vos organisations',
  'Your password': 'Votre mot de passe',
  'Your password has been updated. Sign in with your new password.':
    'Votre mot de passe a été modifié. Connectez-vous avec le nouveau.',
  'Your password is required: the token lets a machine join this organization.':
    'Votre mot de passe est demandé : le jeton permet à une machine de rejoindre cette organisation.',
  'Your recovery codes have been replaced.': 'Vos codes de récupération ont été remplacés.',
  'Your session could not be checked. Try again when the service is available.':
    "Votre session n'a pas pu être vérifiée. Réessayez quand le service sera disponible.",
  'a server running it': "un serveur qui l'exécute",
  'a server closed to the internet': 'un serveur fermé à internet',
  'From the internet': 'Depuis internet',
  'Check again': 'Vérifier à nouveau',
  'Nothing answers from the internet on ports 80 and 443':
    'Rien ne répond depuis internet sur les ports 80 et 443',
  'Nothing answers from the internet on port 80': 'Rien ne répond depuis internet sur le port 80',
  'Nothing answers from the internet on port 443': 'Rien ne répond depuis internet sur le port 443',
  'A firewall is the likely cause, most often the provider’s. Open TCP ports 80 and 443 there, then check again. Until then your applications run, but nobody reaches them.':
    'C’est sans doute un pare-feu, le plus souvent celui de votre hébergeur. Ouvrez-y les ports TCP 80 et 443, puis vérifiez à nouveau. D’ici là, vos applications tournent mais personne ne les atteint.',
  'A firewall is the likely cause, most often the provider’s. Open TCP ports 80 and 443 there, then check again. Until then the application runs, but nobody reaches it.':
    'C’est sans doute un pare-feu, le plus souvent celui de votre hébergeur. Ouvrez-y les ports TCP 80 et 443, puis vérifiez à nouveau. D’ici là, l’application tourne mais personne ne l’atteint.',
  'It answers from the internet now: visitors reach the application.':
    'Elle répond maintenant depuis internet : les visiteurs atteignent l’application.',
  'It answers on ports 80 and 443': 'Il répond sur les ports 80 et 443',
  'It is reached; nothing listens on ports 80 and 443 yet':
    'Il est atteint ; rien n’écoute encore sur les ports 80 et 443',
  'Set its public address first': 'Indiquez d’abord son adresse publique',
  'Not checked: the control plane runs on this server':
    'Non vérifié : le plan de contrôle tourne sur ce serveur',
  'Cannot tell: the control plane could not ask':
    'Impossible à dire : le plan de contrôle n’a pas pu demander',
  'The check did not finish; try again in a moment':
    'La vérification n’a pas abouti ; réessayez dans un instant',
  active: 'actif',
  admin: 'admin',
  agent: 'agent',
  all: 'toutes',
  'as reported by the agents': 'selon les agents',
  building: 'build',
  built: 'construit',
  cancelled: 'annulé',
  'cannot tell yet': "indéterminé pour l'instant",
  'cannot tell: address not set': 'indéterminé : adresse absente',
  'conflicting retry': 'nouvel essai en conflit',
  connected: 'connectés',
  current: 'actuelle',
  day: 'jour',
  days: 'jours',
  'deadline exceeded': 'délai dépassé',
  default: 'par défaut',
  deploys: 'déploie',
  developer: 'développeur',
  disabled: 'désactivé',
  'disk full': 'disque plein',
  'image volume not declared': "volume d'image non déclaré",
  'egress proxy missing': 'proxy de sortie absent',
  'volume used by a container': 'volume utilisé par un conteneur',
  'volume no longer on the server': 'volume absent du serveur',
  'container name already in use': 'nom de conteneur déjà utilisé',
  'development build, not upgraded': 'build de développement, non mis à jour',
  'already on this version or a later one': 'déjà sur cette version ou une plus récente',
  'service predates upgrades': 'service antérieur aux mises à jour',
  'release did not verify': 'version non vérifiée',
  'no control plane on this server': 'pas de panneau sur ce serveur',
  'upgrade by hand once first': 'à mettre à jour une fois à la main',
  'incomplete release': 'version incomplète',
  'control plane not answering': 'le panneau ne répond pas',
  'already on this version': 'déjà sur cette version',
  'files changed by hand': 'fichiers modifiés à la main',
  'images not downloaded': 'images non téléchargées',
  'older release': 'version plus ancienne',
  'no room to copy the database': 'pas de place pour copier la base',
  'another major version of PostgreSQL': 'autre version majeure de PostgreSQL',
  'other Compose files in use': 'autres fichiers Compose utilisés',
  'database not copied': 'base non copiée',
  'migration failed, put back': 'échec de la migration, retour en arrière',
  'new version silent, put back': 'nouvelle version muette, retour en arrière',
  'new version did not open': "la nouvelle version ne s'est pas ouverte",
  'cut short, put back': 'interrompue, retour en arrière',
  'not put back': 'retour en arrière impossible',
  'unknown answer of the server': 'réponse inconnue du serveur',
  'release download failed': 'téléchargement de la version impossible',
  'another upgrade not confirmed yet': 'une autre mise à jour attend sa confirmation',
  'build failed': 'build en échec',
  'build took too long': 'build trop long',
  'no room on the disk for the build': 'pas de place sur le disque pour le build',
  'builder not answering': 'le builder ne répond pas',
  'database not answering': 'la base de données ne répond pas',
  'database not found in its container': 'base de données absente de son conteneur',
  "administrator's password refused": "mot de passe de l'administrateur refusé",
  'backup or restore running': 'sauvegarde ou restauration en cours',
  'dump failed': 'échec de la copie de la base',
  'a view of the database is broken': 'une vue de la base est cassée',
  'collection renamed during the backup': 'collection renommée pendant la sauvegarde',
  'backup too long for the database': 'sauvegarde trop longue pour la base',
  'interrupted by a stop of the agent': 'interrompu par un arrêt de l’agent',
  'storage refused the backup': 'stockage : sauvegarde refusée',
  'no space in the bucket': 'plus de place dans le bucket',
  'storage not answering': 'le stockage ne répond pas',
  'storage certificate not trusted': 'certificat du stockage non reconnu',
  'storage address not allowed': 'adresse du stockage non autorisée',
  'control plane out of reach': 'plan de contrôle injoignable',
  'backup no longer expected': 'sauvegarde plus attendue',
  'backup too large': 'sauvegarde trop volumineuse',
  'restore failed': 'échec de la restauration',
  'backup needs the administrator': "sauvegarde réservée à l'administrateur",
  'no room to restore the backup': 'pas de place pour restaurer la sauvegarde',
  'database out of memory': 'base à court de mémoire',
  'database not empty': 'base de données non vide',
  'archive not in the bucket': 'archive absente du bucket',
  'not the archive of this backup': "pas l'archive de cette sauvegarde",
  'archive cut short or changed': 'archive tronquée ou modifiée',
  'volume changed during the backup': 'volume modifié pendant la sauvegarde',
  'volume holds a device': 'volume contenant un périphérique',
  'volume not empty': 'volume non vide',
  'unsafe archive': 'archive dangereuse',
  'container not paused': 'conteneur impossible à mettre en pause',
  'pause too long': 'pause trop longue',
  'stopped: disk limit': 'arrêté : limite disque',
  down: 'hors service',
  draining: 'drainage',
  encrypted: 'chiffré',
  enrolling: 'inscription',
  'exit code {code}': 'code de sortie {code}',
  expired: 'expiré',
  degraded: 'dégradée',
  failed: 'échec',
  'health check': 'contrôle de santé',
  high: 'élevée',
  'if enabled': 'si activée',
  'image not found': 'image introuvable',
  'invalid input': 'entrée invalide',
  invalidated: 'invalidé',
  invoices: 'factures',
  'is where it will run.': "est l'endroit où elle tournera.",
  'lease superseded': 'bail remplacé',
  live: 'en ligne',
  succeeded: 'réussi',
  'not a scratch volume': "pas un volume d'essai",
  'not running': 'ne tourne pas',
  'lookup failed': 'résolution impossible',
  'malformed request': 'requête mal formée',
  manual: 'manuel',
  'mean {value}': 'moyenne {value}',
  'median {s} s': 'médiane {s} s',
  member: 'membre',
  never: 'jamais',
  'never deployed': 'jamais déployée',
  'no environment yet': 'aucun environnement',
  'no record': 'aucun enregistrement',
  'no server running it': "aucun serveur qui l'exécute",
  'no server runs it yet': "aucun serveur ne l'exécute encore",
  none: 'aucun',
  'not backed up': 'non sauvegardée',
  'not connected': 'non connecté',
  'shell connected': 'shell connecté',
  'not reported yet': 'pas encore signalé',
  'not set': 'non défini',
  'not supported by this agent': 'non prise en charge par cet agent',
  now: 'maintenant',
  'of {total}': 'sur {total}',
  off: 'désactivé',
  on: 'activé',
  'on time': "à l'heure",
  'one environment': 'un environnement',
  'one project': 'un projet',
  operator: 'opérateur',
  or: 'ou',
  'out {rate}': 'sortie {rate}',
  owner: 'propriétaire',
  'partly a server running it': "en partie un serveur qui l'exécute",
  'private address': 'adresse privée',
  protected: 'protégé',
  'protected · admins deploy and set secrets':
    'protégé · les admins déploient et gèrent les secrets',
  public: 'public',
  queued: 'en file',
  read: 'lecture',
  ready: 'prêt',
  refused: 'refusé',
  'refused · lease superseded': 'refusé · bail remplacé',
  'registry certificate not trusted': 'certificat du registre non reconnu',
  'registry refused the pull': 'le registre a refusé le pull',
  'Stopping the application': "Arrêt de l'application",
  '{done} of {total} steps done': '{done} étapes faites sur {total}',
  'Remove its route on {server}': 'Retirer sa route sur {server}',
  'Stop a replica on {server}': 'Arrêter une réplique sur {server}',
  'Remove the stopped replica on {server}': 'Retirer la réplique arrêtée sur {server}',
  'Change its route on {server}': 'Changer sa route sur {server}',
  'under way': 'en cours',
  done: 'fait',
  'Queued: its servers are told in a moment.':
    'En file : ses serveurs sont prévenus dans un instant.',
  'Its servers are removing what they still hold of it: its routes and containers. It is deleted as soon as they confirm.':
    "Ses serveurs retirent ce qu'ils gardent encore d'elle : ses routes et ses conteneurs. Elle est supprimée dès qu'ils le confirment.",
  'command not in the image': "commande absente de l'image",
  'command not executable': 'commande non exécutable',
  'stopped before it was healthy': 'arrêté avant d’être en bonne santé',
  'nothing answers on its port': 'rien ne répond sur son port',
  'health check unanswered': 'contrôle de santé sans réponse',
  'health check path not found': 'chemin du contrôle de santé introuvable',
  'health check answered 4xx': 'contrôle de santé en 4xx',
  'health check answered 5xx': 'contrôle de santé en 5xx',
  'no single port to check': 'pas un seul port à contrôler',
  'health check not steady in time': 'contrôle de santé pas assez stable à temps',
  'the health check passed, but not enough times in a row before its deadline':
    "le contrôle de santé a réussi, mais pas assez de fois d'affilée avant son échéance",
  'A replica did not become healthy in time: its health check passed, but not as many times in a row as run.healthcheck.healthy_threshold asks before its deadline.':
    "Une réplique n'est pas devenue saine à temps : son contrôle de santé a réussi, mais pas autant de fois d'affilée que run.healthcheck.healthy_threshold le demande avant son échéance.",
  "the container's command is not in its image":
    "la commande du conteneur n'est pas dans son image",
  "the container's command is not executable": "la commande du conteneur n'est pas exécutable",
  'the container stopped before it was healthy':
    "le conteneur s'est arrêté avant d'être en bonne santé",
  'nothing answers on the port the health check reaches':
    'rien ne répond sur le port que le contrôle de santé atteint',
  'the health check got no answer in time': "le contrôle de santé n'a pas eu de réponse à temps",
  "the health check's path answered 404 Not Found":
    'le chemin du contrôle de santé a répondu 404 Not Found',
  "the health check's path answered with a 4xx status":
    'le chemin du contrôle de santé a répondu avec un statut 4xx',
  "the health check's path answered with a 5xx status":
    'le chemin du contrôle de santé a répondu avec un statut 5xx',
  'the health check has no single port to reach':
    "le contrôle de santé n'a pas un seul port à atteindre",
  "A replica did not start: its command is not in the image. Check run.command in shipkeep.yml, or the image's own command.":
    "Une réplique n'a pas démarré : sa commande n'est pas dans l'image. Vérifiez run.command dans shipkeep.yml, ou la commande propre à l'image.",
  'A replica did not start: its command is a file it may not run. Make it executable in the image.':
    "Une réplique n'a pas démarré : sa commande est un fichier qu'elle ne peut pas exécuter. Rendez-le exécutable dans l'image.",
  'A replica stopped before it became healthy: its logs, on its application page, say why.':
    "Une réplique s'est arrêtée avant d'être en bonne santé : ses journaux, sur la page de son application, disent pourquoi.",
  'A replica did not become healthy: nothing answers on its port. Check that the application listens on run.port, on every address (0.0.0.0), not only 127.0.0.1. Give it a longer run.healthcheck.start_period if it starts slowly.':
    "Une réplique n'est pas devenue saine : rien ne répond sur son port. Vérifiez que l'application écoute sur run.port, sur toutes les adresses (0.0.0.0), pas seulement 127.0.0.1. Donnez-lui un run.healthcheck.start_period plus long si elle démarre lentement.",
  'A replica did not become healthy: its health check got no answer in time. Give it a longer run.healthcheck.start_period if it starts slowly.':
    "Une réplique n'est pas devenue saine : son contrôle de santé n'a pas eu de réponse à temps. Donnez-lui un run.healthcheck.start_period plus long si elle démarre lentement.",
  'A replica did not become healthy: its health check path answered 404 Not Found. Check run.healthcheck.path in shipkeep.yml.':
    "Une réplique n'est pas devenue saine : le chemin de son contrôle de santé a répondu 404 Not Found. Vérifiez run.healthcheck.path dans shipkeep.yml.",
  'A replica did not become healthy: its health check path answered with a 4xx status. The path must answer without signing in.':
    "Une réplique n'est pas devenue saine : le chemin de son contrôle de santé a répondu avec un statut 4xx. Ce chemin doit répondre sans connexion.",
  'A replica did not become healthy: its health check path answered with a 5xx status. Its logs, on its application page, say why.':
    "Une réplique n'est pas devenue saine : le chemin de son contrôle de santé a répondu avec un statut 5xx. Ses journaux, sur la page de son application, disent pourquoi.",
  'A replica could not be checked: its image exposes no single port. Set run.port in shipkeep.yml.':
    "Une réplique n'a pas pu être contrôlée : son image n'expose pas un seul port. Indiquez run.port dans shipkeep.yml.",
  'registry error': 'erreur du registre',
  'registry pull limit reached': 'limite de téléchargements du registre atteinte',
  'registry unreachable': 'registre injoignable',
  releasing: 'release',
  removed: 'retiré',
  restore: 'restauration',
  revoked: 'révoqué',
  rollback: 'rollback',
  'rolled back': 'retour arrière',
  rotation: 'rotation',
  running: 'en marche',
  'runs the release command': 'exécute la commande de release',
  scheduling: 'placement',
  standard: 'standard',
  starting: 'démarrage',
  stop: 'arrêt',
  'stop requested': 'arrêt demandé',
  stopped: 'arrêtée',
  stopping: 'arrêt en cours',
  'stopping the previous release': "arrêt de l'ancienne version",
  superseded: 'remplacé',
  switching: 'bascule',
  system: 'système',
  text: 'texte',
  undone: 'défait',
  unhealthy: 'défaillant',
  'unknown error': 'erreur inconnue',
  user: 'utilisateur',
  'version {n}': 'version {n}',
  viewer: 'lecture',
  webhook: 'webhook',
  'whole organization': "toute l'organisation",
  'with a build': 'avec un build',
  'you@company.com': 'vous@entreprise.fr',
  '{date} · version {n}': '{date} · version {n}',
  '{live} live · {failed} failed · {cancelled}':
    '{live} en ligne · {failed} en échec · {cancelled}',
  '1 cancelled': '{n} annulé',
  '{n} cancelled': '{n} annulés',
  '{name} down': '{name} hors service',
  '{name} no heartbeat for {s} s': '{name} sans heartbeat depuis {s} s',
  '{name} stops working immediately.': '{name} cesse de fonctionner immédiatement.',
  '{name} suspect': '{name} suspect',
  '{name} will stop working immediately after revocation.':
    '{name} cessera de fonctionner dès sa révocation.',
  '{name}: deployment failed': '{name} : déploiement en échec',
  '{n} agent connected · mTLS': '{n} agent connecté · mTLS',
  '{n} agent connected · outbound mTLS, no inbound port':
    '{n} agent connecté · mTLS sortant, aucun port entrant',
  '{n} agents connected · mTLS': '{n} agents connectés · mTLS',
  '{n} agents connected · outbound mTLS, no inbound port':
    '{n} agents connectés · mTLS sortant, aucun port entrant',
  '{n} application': '{n} application',
  '{n} applications': '{n} applications',
  '{n} environment': '{n} environnement',
  '{n} environments': '{n} environnements',
  '{n} private registries stored.': '{n} registres privés enregistrés.',
  '{n} private registry stored.': '{n} registre privé enregistré.',
  '{n} project': '{n} projet',
  '{n} projects': '{n} projets',
  '{n} server': '{n} serveur',
  '{n} server enrolled, {ready} ready.': '{n} serveur inscrit, {ready} prêt.',
  '{n} servers': '{n} serveurs',
  '{n} failing': '{n} en échec',
  '{n} member': '{n} membre',
  '{n} members': '{n} membres',
  '{n} recovery code remaining. Each code can be used once.':
    "{n} code de récupération restant. Chaque code ne sert qu'une fois.",
  '{n} recovery codes remaining. Each code can be used once.':
    "{n} codes de récupération restants. Chaque code ne sert qu'une fois.",
  '{n} servers enrolled, {ready} ready.': '{n} serveurs inscrits, {ready} prêts.',
  '{n} suspect': '{n} suspect',
  '{applications} in {environments}': '{applications} dans {environments}',
  '{running} of at least {n} replica running': '{running} sur au moins {n} réplique en marche',
  '{running} of at least {n} replicas running': '{running} sur au moins {n} répliques en marche',
  '{running} of {n} replica running': '{running} sur {n} réplique en marche',
  '{running} of {n} replicas running': '{running} sur {n} répliques en marche',
  'A name has at most 64 characters, and no control character.':
    'Un nom a au plus 64 caractères, sans caractère de contrôle.',
  'Shown instead of your address. Never used to sign in.':
    'Affiché à la place de votre adresse. Jamais utilisé pour vous connecter.',
  'The name could not be saved. Try again.': "Le nom n'a pas pu être enregistré. Réessayez.",
  'Sessions could not be read. Reload the page to try again.':
    'Les sessions n’ont pas pu être lues. Rechargez la page pour réessayer.',
  'Sign out {device}': 'Déconnecter {device}',
  'The session could not be signed out. Try again.':
    "La session n'a pas pu être déconnectée. Réessayez.",
  'The other sessions could not be signed out. Try again.':
    "Les autres sessions n'ont pas pu être déconnectées. Réessayez.",
  'Sign out every other session': 'Déconnecter toutes les autres sessions',
  'These are the 100 most recently active sessions.':
    'Voici les 100 sessions actives le plus récemment.',
  'This device': 'Cet appareil',
  'Unknown device': 'Appareil inconnu',
  'Where your account is signed in. Signing out another session ends it at its next request.':
    'Là où votre compte est connecté. Déconnecter une autre session y met fin à sa prochaine requête.',
  '{browser} on {system}': '{browser} sur {system}',
  'last active {at}': 'active le {at}',
  'signed in {at}': 'connectée le {at}',
  '{s} s ago': 'il y a {s} s',
  '{trigger} deployment started': 'déploiement {trigger} lancé',
  '{used} of {limit}': '{used} sur {limit}',
  '− Current version · + Your draft': '− Version actuelle · + Votre brouillon',
  'Deployment not found': 'Déploiement introuvable',
  'This deployment does not exist in this application, or you cannot see it.':
    "Ce déploiement n'existe pas dans cette application, ou vous ne pouvez pas le voir.",
  'This deployment could not be read.': "Ce déploiement n'a pas pu être lu.",
  Timeline: 'Chronologie',
  'steps and agent actions': 'étapes et actions des agents',
  'No step recorded for this deployment.': 'Aucune étape enregistrée pour ce déploiement.',
  'Only the first 200 agent actions are listed.':
    'Seules les 200 premières actions des agents sont listées.',
  'Build output': 'Sortie du build',
  'The build output could not be loaded.': 'La sortie du build n’a pas pu être chargée.',
  'reading the build output…': 'lecture de la sortie du build…',
  'Only the last 8192 lines of the build are shown.':
    'Seules les 8192 dernières lignes du build sont affichées.',
  'The build has written nothing yet.': 'Le build n’a encore rien écrit.',
  'No build output was kept.': 'Aucune sortie de build n’a été conservée.',
  'Release command output': 'Sortie de la commande de release',
  'The release command output could not be loaded.':
    'La sortie de la commande de release n’a pas pu être chargée.',
  'reading the release command output…': 'lecture de la sortie de la commande de release…',
  'Only the last 8192 lines of the release command are shown.':
    'Seules les 8192 dernières lignes de la commande de release sont affichées.',
  'The release command has written nothing yet.': 'La commande de release n’a encore rien écrit.',
  'No release command output was kept.':
    'Aucune sortie de la commande de release n’a été conservée.',
  'by {name}': 'par {name}',
  'Stop queued': 'Arrêt mis en file',
  'Deployment queued': 'Déploiement mis en file',
  Details: 'Détails',
  'Open deployment {release}': 'Ouvrir le déploiement {release}',
  Starting: 'Démarrage',
  Draining: 'Drainage',
  'Previous release stopping': "Arrêt de l'ancienne version",
  'Stop previous': 'Arrêt',
  'Server not found': 'Serveur introuvable',
  'This server does not exist in this organization, or you cannot see it.':
    "Ce serveur n'existe pas dans cette organisation, ou vous ne pouvez pas le voir.",
  'This server could not be read.': "Ce serveur n'a pas pu être lu.",
  'agent {version}': 'agent {version}',
  Terminal: 'Terminal',
  Agent: 'Agent',
  'The agent log is not shown here yet. Each application lists the actions its agent ran.':
    "Le journal de l'agent n'est pas encore affiché ici. Chaque application liste les actions que son agent a exécutées.",
  'The applications with replicas on this server, as its agent last reported them. CPU and memory are the limits of those replicas together.':
    'Les applications qui ont des répliques sur ce serveur, telles que son agent les a signalées en dernier. Le processeur et la mémoire sont les limites de ces répliques, additionnées.',
  'No replica runs on this server.': 'Aucune réplique ne tourne sur ce serveur.',
  'Only the first 200 replicas are counted.': 'Seules les 200 premières répliques sont comptées.',
  'Not reported': 'Non signalé',
  Enrolled: 'Inscrit le',
  '{cpu} reserved for the control plane': '{cpu} réservé au plan de contrôle',
  '{n} core': '{n} cœur',
  '{n} cores': '{n} cœurs',
  '{memory} reserved for the control plane': '{memory} réservés au plan de contrôle',
  Hostname: "Nom d'hôte",
  'Operating system': "Système d'exploitation",
  Kernel: 'Noyau',
  Architecture: 'Architecture',
  'None declared': 'Aucune déclarée',
  'suspect after 15 s without one': 'suspect après 15 s sans signal',
  'of {total} · {percent} %': 'sur {total} · {percent} %',
  'Builds: {used}, max {most}': 'Builds : {used}, max {most}',
  // Maintenance (#256, ADR 0025)
  Disable: 'Désactiver',
  'Enter maintenance': 'Mettre en maintenance',
  'Leave maintenance': 'Sortir de la maintenance',
  'Caddy serves a maintenance page; containers keep running.':
    'Caddy sert une page de maintenance, les conteneurs restent actifs.',
  'Visitors see the maintenance page and the replicas keep running. Disabling it sends visitors to them again.':
    'Les visiteurs voient la page de maintenance et les répliques continuent de tourner. La désactiver les renvoie vers elles.',
  'It has no domain, so there is no route to show a maintenance page on.':
    "Elle n'a aucun domaine : il n'y a pas de route où afficher une page de maintenance.",
  'Enable it now': "L'activer maintenant",
  'Keep it live': 'La laisser en ligne',
  'Entering…': 'Activation…',
  'Leaving…': 'Désactivation…',
  'Maintenance of {release}': 'Maintenance de {release}',
  'End of maintenance of {release}': 'Fin de maintenance de {release}',
  maintenance: 'maintenance',
  'end of maintenance': 'fin de maintenance',
  'maintenance requested': 'maintenance demandée',
  'end of maintenance requested': 'fin de maintenance demandée',
  'Maintenance queued': 'Maintenance mise en file',
  'End of maintenance queued': 'Fin de maintenance mise en file',
  'Routes switched': 'Routes basculées',
  'in maintenance': 'en maintenance',
  'entering maintenance': 'mise en maintenance',
  'leaving maintenance': 'sortie de maintenance',
  'In maintenance: visitors see the maintenance page, and the replicas keep running. Leave maintenance to deploy again.':
    'En maintenance : les visiteurs voient la page de maintenance et les répliques continuent de tourner. Sortez de la maintenance pour déployer à nouveau.',
  'Agent upgrades': 'Mises à jour des agents',
  '1 server runs an older agent than the control plane, {version}.':
    '1 serveur exécute un agent plus ancien que le plan de contrôle, {version}.',
  '{n} servers run an older agent than the control plane, {version}.':
    '{n} serveurs exécutent un agent plus ancien que le plan de contrôle, {version}.',
  'Upgrading agents to {version}: server {n} of {total}, {name}.':
    'Mise à jour des agents vers {version} : serveur {n} sur {total}, {name}.',
  '1 server still runs an older agent than {version}.':
    '1 serveur exécute encore un agent plus ancien que {version}.',
  '{n} servers still run an older agent than {version}.':
    '{n} serveurs exécutent encore un agent plus ancien que {version}.',
  'Upgrade agents': 'Mettre à jour les agents',
  'The upgrade stopped at {name}.': "La mise à jour s'est arrêtée sur {name}.",
  'Reason: {reason}.': 'Raison : {reason}.',
  'Servers, in the order of their turns': "Serveurs, dans l'ordre de leur tour",
  upgraded: 'à jour',
  upgrading: 'en cours',
  waiting: 'en attente',
  'upgrade stopped': 'mise à jour arrêtée',
  'One server at a time. Each agent checks the release signature, restarts, and comes back; applications keep running.':
    'Un serveur à la fois. Chaque agent vérifie la signature de la version, redémarre et revient ; les applications continuent de tourner.',
  '{name} was not connected when its turn came.':
    "{name} n'était pas connecté quand son tour est venu.",
  'Another action, such as a deployment, kept running on {name}.':
    'Une autre action, comme un déploiement, est restée en cours sur {name}.',
  'The release could not be read from GitHub. Check that the control plane reaches github.com.':
    "La version n'a pas pu être lue sur GitHub. Vérifiez que le plan de contrôle joint github.com.",
  'The agent of {name} refused or failed the upgrade.':
    "L'agent de {name} a refusé ou raté la mise à jour.",
  'The new agent did not start on {name}: the previous version is back.':
    "Le nouvel agent n'a pas démarré sur {name} : la version précédente est revenue.",
  'The new agent of {name} did not come back in time.':
    "Le nouvel agent de {name} n'est pas revenu à temps.",
  'An agent upgrade is already running.': 'Une mise à jour des agents est déjà en cours.',
  'Every agent already runs this version or a later one.':
    'Chaque agent exécute déjà cette version ou une plus récente.',
  'The control plane was upgraded meanwhile. Reload the page and try again.':
    'Le plan de contrôle a été mis à jour entre-temps. Rechargez la page et réessayez.',
  'This control plane is a development build: it has no release to upgrade agents to.':
    "Ce plan de contrôle est une version de développement : il n'a pas de version vers laquelle mettre à jour les agents.",
  'A rollout upgrades at most 1,000 servers.': 'Une mise à jour porte sur 1 000 serveurs au plus.',
  'This is a development build: it has no release to go to.':
    'Ceci est une version de développement : aucune version publiée ne lui succède.',
  'This server runs Shipkeep {running}. Version {version} is available.':
    'Ce serveur fait tourner Shipkeep {running}. La version {version} est disponible.',
  'What it changes': "Ce qu'elle change",
  'This server runs Shipkeep {running}, the newest version.':
    'Ce serveur fait tourner Shipkeep {running}, la version la plus récente.',
  'This server runs Shipkeep {running}. Whether there is a newer version could not be read from GitHub.':
    "Ce serveur fait tourner Shipkeep {running}. GitHub n'a pas pu dire s'il existe une version plus récente.",
  'Upgrade to {version}': 'Passer à {version}',
  'Upgrade Shipkeep to {version}': 'Passer Shipkeep à {version}',
  Upgrade: 'Mettre à jour',
  'Not now': 'Pas maintenant',
  'Type the name of this server to confirm:': 'Saisissez le nom de ce serveur pour confirmer :',
  'The interface closes for a minute or two. Applications keep running, and this page comes back by itself.':
    "L'interface se ferme une minute ou deux. Les applications continuent de tourner, et cette page revient d'elle-même.",
  'Shipkeep checks {version} before anyone uses it. If it does not work, {running} comes back by itself, with everything it has now.':
    "Shipkeep vérifie {version} avant que quelqu'un l'utilise. Si elle ne fonctionne pas, {running} revient d'elle-même, avec tout ce qu'elle a maintenant.",
  'Upgrading Shipkeep to {version}. The interface closes for a minute or two, and this page comes back by itself. Applications keep running.':
    "Shipkeep passe à {version}. L'interface se ferme une minute ou deux, et cette page revient d'elle-même. Les applications continuent de tourner.",
  'The interface is closed while the server starts Shipkeep {version}. Keep this page open: it comes back by itself. Applications keep running.':
    "L'interface est fermée pendant que le serveur démarre Shipkeep {version}. Gardez cette page ouverte : elle revient d'elle-même. Les applications continuent de tourner.",
  'It takes longer than usual. On the server, this command says where it is:':
    "C'est plus long que d'habitude. Sur le serveur, cette commande dit où il en est :",
  'On the server, this command shows what happened:':
    "Sur le serveur, cette commande montre ce qui s'est passé :",
  'Upgraded to {version} on {date}.': 'Passé à {version} le {date}.',
  'Only an owner of this organization can upgrade it.':
    'Seul un propriétaire de cette organisation peut le mettre à jour.',
  'Download the bundle of {version} on the server and check its signature, as the guide shows. Then run, from the same directory:':
    "Téléchargez l'archive de {version} sur le serveur et vérifiez sa signature, comme le montre le guide. Puis lancez, depuis le même dossier :",
  'How to upgrade on the server': 'Comment mettre à jour sur le serveur',
  'The agent of this server is too old to upgrade the control plane. Upgrade the agents first, on the Servers page.':
    "L'agent de ce serveur est trop ancien pour mettre à jour le plan de contrôle. Mettez d'abord les agents à jour, sur la page Serveurs.",
  'The agent of this server is not connected, and the upgrade goes through it. Check shipkeep-agent on the server.':
    "L'agent de ce serveur n'est pas connecté, et la mise à jour passe par lui. Vérifiez shipkeep-agent sur le serveur.",
  'The upgrade to {version} did not start. Nothing was changed.':
    "Le passage à {version} n'a pas commencé. Rien n'a changé.",
  'The upgrade to {version} did not work. Shipkeep went back to {running}, with everything it had.':
    "Le passage à {version} n'a pas fonctionné. Shipkeep est revenu à {running}, avec tout ce qu'il avait.",
  'The upgrade to {version} failed, and going back to {running} did not finish.':
    "Le passage à {version} a échoué, et le retour à {running} n'est pas allé au bout.",
  'The server did not say how the upgrade to {version} ended. Shipkeep runs {running}.':
    "Le serveur n'a pas dit comment le passage à {version} s'est terminé. Shipkeep tourne en {running}.",
  'The agent of this server does not know how to do it. Upgrade it first.':
    "L'agent de ce serveur ne sait pas le faire. Mettez-le d'abord à jour.",
  'The server was too busy to take it in time. Try again.':
    'Le serveur était trop occupé pour la prendre à temps. Réessayez.',
  'The disk of the server is full. Free some space, then try again.':
    'Le disque du serveur est plein. Libérez de la place, puis réessayez.',
  'The signature of {version} did not verify, so the server did not use it. Do not install this release by hand either.':
    "La signature de {version} n'est pas valide, donc le serveur ne l'a pas utilisée. N'installez pas non plus cette version à la main.",
  'The server could not download {version} from GitHub. Check that it reaches github.com, then try again.':
    "Le serveur n'a pas pu télécharger {version} depuis GitHub. Vérifiez qu'il joint github.com, puis réessayez.",
  'Its agent is not set up as the one of the control plane.':
    "Son agent n'est pas configuré comme celui du plan de contrôle.",
  'This installation is older than upgrades from the interface. Upgrade it on the server this once; the next upgrades can start from here.':
    "Cette installation date d'avant les mises à jour depuis l'interface. Mettez-la à jour sur le serveur cette fois ; les suivantes pourront partir d'ici.",
  'The release is not complete. Wait for the next one.':
    "La version publiée n'est pas complète. Attendez la suivante.",
  'The control plane or its database was not running normally. Check its containers on the server, then try again.':
    'Le plan de contrôle ou sa base ne tournait pas normalement. Vérifiez ses conteneurs sur le serveur, puis réessayez.',
  'The server runs this version already.': 'Le serveur fait déjà tourner cette version.',
  'Files of the installation were changed by hand, and the upgrade would replace them. Upgrade it on the server: the script names them and keeps a copy.':
    "Des fichiers de l'installation ont été modifiés à la main, et la mise à jour les remplacerait. Mettez-la à jour sur le serveur : le script les nomme et en garde une copie.",
  'The server could not download the images of {version}. Check that it reaches ghcr.io and docker.io, then try again.':
    "Le serveur n'a pas pu télécharger les images de {version}. Vérifiez qu'il joint ghcr.io et docker.io, puis réessayez.",
  '{version} is older than the version that runs.':
    '{version} est plus ancienne que la version qui tourne.',
  'The disk of the server has no room for a copy of the database, which the upgrade keeps to go back to. Free some space, then try again.':
    "Le disque du serveur n'a pas la place pour une copie de la base, que la mise à jour garde pour pouvoir revenir en arrière. Libérez de la place, puis réessayez.",
  '{version} runs another major version of PostgreSQL, which has its own procedure. Its release notes say how.':
    "{version} utilise une autre version majeure de PostgreSQL, qui a sa propre procédure. Ses notes de version l'expliquent.",
  'This installation was started with Compose files of its own, which an upgrade does not know.':
    "Cette installation a été démarrée avec ses propres fichiers Compose, qu'une mise à jour ne connaît pas.",
  'The database could not be copied.': "La base n'a pas pu être copiée.",
  'The new version did not start, or could not change the database.':
    "La nouvelle version n'a pas démarré, ou n'a pas pu modifier la base.",
  'The new version started, and did not answer.':
    "La nouvelle version a démarré, mais n'a pas répondu.",
  'The new version worked when it was checked, then did not start.':
    "La nouvelle version fonctionnait lors de la vérification, puis n'a pas démarré.",
  'The server stopped during the upgrade.': "Le serveur s'est arrêté pendant la mise à jour.",
  'Somebody has to finish it on the server. Your data is there, in the database or in its copy.':
    "Quelqu'un doit la terminer sur le serveur. Vos données y sont, dans la base ou dans sa copie.",
  'An upgrade is already under way.': 'Une mise à jour est déjà en cours.',
  'Another release is offered now. Read what it changes, then ask again.':
    "Une autre version est proposée maintenant. Lisez ce qu'elle change, puis recommencez.",
  'No newer release is offered any more.': "Aucune version plus récente n'est proposée.",
  'The release could not be read from GitHub. Check that the control plane reaches github.com and api.github.com.':
    "La version n'a pas pu être lue sur GitHub. Vérifiez que le plan de contrôle joint github.com et api.github.com.",
  'The logs could not be loaded.': 'Les logs n’ont pas pu être chargés.',
  'This installation keeps no logs: its control plane has no log store.':
    'Cette installation ne garde pas de logs : son plan de contrôle n’a pas de stockage de logs.',
  'Search the logs': 'Chercher dans les logs',
  paused: 'en pause',
  'No line in the last hour.': 'Aucune ligne dans la dernière heure.',
  'connecting…': 'connexion…',
  Disconnect: 'Déconnecter',
  'Terminal output': 'Sortie du terminal',
  'The session could not be opened. Is the application running?':
    'La session n’a pas pu être ouverte. L’application tourne-t-elle ?',
  'Connected to a shell in the first replica.': 'Connecté à un shell dans la première réplique.',
  'The session was closed.': 'La session a été fermée.',
  'The command exited with code {code}.': 'La commande s’est terminée avec le code {code}.',
  'The command exited.': 'La commande s’est terminée.',
  'The session reached its time limit.': 'La session a atteint sa limite de temps.',
  'The session failed.': 'La session a échoué.',
  'The server did not join the session in time.': 'Le serveur n’a pas rejoint la session à temps.',
  'The server left the session.': 'Le serveur a quitté la session.',
  'Too much input was waiting: the session was closed.':
    'Trop de saisie était en attente : la session a été fermée.',
  'You signed out: the session was closed.': 'Vous vous êtes déconnecté : la session a été fermée.',
  'You no longer have access to this container.': 'Vous n’avez plus accès à ce conteneur.',
  'The control plane restarted: the session was closed.':
    'Le control plane a redémarré : la session a été fermée.',
  'One private GitHub App for each GitHub account you deploy from. It reads only the repositories you install it on, and tells Shipkeep of their pushes.':
    'Une App GitHub privée pour chaque compte GitHub depuis lequel vous déployez. Elle ne lit que les dépôts sur lesquels vous l’installez, et prévient Shipkeep de leurs pushs.',
  '{name} is removed from Shipkeep. It is still on GitHub: delete it there, in its settings.':
    '{name} est retirée de Shipkeep. Elle existe encore sur GitHub : supprimez-la là-bas, dans ses paramètres.',
  'GitHub account': 'Compte GitHub',
  'no application': 'aucune application',
  'Not installed yet': 'Pas encore installée',
  'Suspended on GitHub': 'Suspendue sur GitHub',
  'GitHub does not answer': 'GitHub ne répond pas',
  'Not checked': 'Non vérifiée',
  'Not listed': 'Non listée',
  'Checking…': 'Vérification…',
  'One step is left: choose on GitHub the repositories this App may read.':
    'Il reste une étape : choisir sur GitHub les dépôts que cette App peut lire.',
  'connected on {date}': 'connectée le {date}',
  'None is deployed from its repositories.': 'Aucune n’est déployée depuis ses dépôts.',
  'They could not all be read.': 'Elles n’ont pas toutes pu être lues.',
  'They could not be read.': 'Ils n’ont pas pu être lus.',
  'Choose repositories': 'Choisir des dépôts',
  'GitHub refuses this App, or did not answer. If the App was deleted on GitHub, replace it or remove it here.':
    'GitHub refuse cette App, ou n’a pas répondu. Si l’App a été supprimée sur GitHub, remplacez-la ou retirez-la ici.',
  'Remove {name}?': 'Retirer {name} ?',
  'Remove the App': 'Retirer l’App',
  'Shipkeep erases its key and its secrets, and no longer reaches the repositories of {account}.':
    'Shipkeep efface sa clé et ses secrets, et n’atteint plus les dépôts de {account}.',
  'Applications deployed from its repositories stop following them.':
    'Les applications déployées depuis ses dépôts cessent de les suivre.',
  'These stop following their repository:': 'Celles-ci cessent de suivre leur dépôt :',
  'No application is deployed from its repositories.':
    'Aucune application n’est déployée depuis ses dépôts.',
  'The App stays on GitHub: delete it there afterwards.':
    'L’App reste sur GitHub : supprimez-la là-bas ensuite.',
  'Connect a GitHub account': 'Connecter un compte GitHub',
  'Connect another GitHub account': 'Connecter un autre compte GitHub',
  'GitHub creates an App on that account, private to it, in about a minute. You then choose the repositories it may read.':
    'GitHub crée une App sur ce compte, privée, en une minute environ. Vous choisissez ensuite les dépôts qu’elle peut lire.',
  'The one you are signed in to on GitHub.': 'Celui auquel vous êtes connecté sur GitHub.',
  'One you own on GitHub.': 'Une organisation qui vous appartient sur GitHub.',
  'An account that belongs to someone else? They connect it themselves, once they are an owner of this organization.':
    'Le compte de quelqu’un d’autre ? Cette personne le connecte elle-même, une fois propriétaire de cette organisation.',
  'No GitHub account yet. An owner of the organization connects one.':
    'Aucun compte GitHub pour l’instant. Un propriétaire de l’organisation en connecte un.',
  'This organization already has 10 GitHub Apps. Remove one first.':
    'Cette organisation a déjà 10 Apps GitHub. Retirez-en une d’abord.',
  'GitHub knows no such installation of this organization’s Apps. If the App was deleted on GitHub, replace it from the integrations.':
    'GitHub ne connaît pas cette installation parmi les Apps de cette organisation. Si l’App a été supprimée sur GitHub, remplacez-la depuis les intégrations.',
  'This GitHub App was just replaced or removed. Install the one in place.':
    'Cette App GitHub vient d’être remplacée ou retirée. Installez celle qui est en place.',
  'An owner connects a GitHub account, once. Shipkeep then reads only the repositories you give it access to.':
    'Un propriétaire connecte un compte GitHub, une seule fois. Shipkeep ne lit ensuite que les dépôts auxquels vous lui donnez accès.',
  'No GitHub App of the organization reaches this repository: choose another one.':
    'Aucune App GitHub de l’organisation n’atteint ce dépôt : choisissez-en un autre.',
  'Open the Git sources': 'Ouvrir les sources Git',
  'The GitHub integration could not be read.': 'L’intégration GitHub n’a pas pu être lue.',
  Connected: 'Connectée',
  'Install on repositories': 'Installer sur des dépôts',
  'Open on GitHub': 'Ouvrir sur GitHub',
  Repositories: 'Dépôts',
  'GitHub could not be reached. Try again in a moment.':
    'GitHub n’a pas pu être joint. Réessayez dans un instant.',
  'default branch {branch}': 'branche par défaut {branch}',
  private: 'privé',
  'Only the first 500 repositories are listed.': 'Seuls les 500 premiers dépôts sont listés.',
  'Reading the repositories…': 'Lecture des dépôts…',
  'GitHub App': 'App GitHub',
  'Where GitHub creates the App': 'Où GitHub crée l’App',
  'My GitHub account': 'Mon compte GitHub',
  'A GitHub organization': 'Une organisation GitHub',
  'GitHub organization': 'Organisation GitHub',
  'Opening GitHub…': 'Ouverture de GitHub…',
  'Create the GitHub App': 'Créer l’App GitHub',
  'GitLab, Gitea and Bitbucket are planned.': 'GitLab, Gitea et Bitbucket sont prévus.',
  'Connecting the App GitHub created…': 'Connexion de l’App créée par GitHub…',
  'This link expired or was already used. Start again from the integrations.':
    'Ce lien a expiré ou a déjà servi. Recommencez depuis les intégrations.',
  'GitHub created the App, but Shipkeep could not keep it. Delete it on GitHub, then start again.':
    'GitHub a créé l’App, mais Shipkeep n’a pas pu la conserver. Supprimez-la sur GitHub, puis recommencez.',
  'Open the App on GitHub': 'Ouvrir l’App sur GitHub',
  'Asking GitHub about the installation…': 'Vérification de l’installation auprès de GitHub…',
  'This is not a link from GitHub.': 'Ce n’est pas un lien de GitHub.',
  'Installed on {account}': 'Installée sur {account}',
  'GitHub suspends this installation: Shipkeep reaches none of its repositories until an owner of the account resumes it there.':
    'GitHub suspend cette installation : Shipkeep n’atteint aucun de ses dépôts tant qu’un propriétaire du compte ne la rétablit pas là-bas.',
  'Shipkeep can deploy from every repository of this account.':
    'Shipkeep peut déployer depuis tous les dépôts de ce compte.',
  'Shipkeep can deploy from the repositories you chose:':
    'Shipkeep peut déployer depuis les dépôts que vous avez choisis :',
  'It includes no repository.': 'Elle ne comprend aucun dépôt.',
  'Its repositories could not be listed. They are in the integrations.':
    'Ses dépôts n’ont pas pu être listés. Ils sont dans les intégrations.',
  'Your request went to the owners of the GitHub organization. Nothing is installed until one of them accepts it on GitHub: the repositories then appear in the integrations.':
    'Votre demande est partie aux propriétaires de l’organisation GitHub. Rien n’est installé tant que l’un d’eux ne l’accepte pas sur GitHub : les dépôts apparaissent alors dans les intégrations.',
  'GitHub saved your change, and tells Shipkeep by itself: the repositories appear in the integrations in a moment. Only an owner of this organization can check it here.':
    'GitHub a enregistré votre changement et prévient Shipkeep de lui-même : les dépôts apparaissent dans les intégrations dans un instant. Seul un propriétaire de cette organisation peut le vérifier ici.',
  'You are signed out. Sign in, then open this page again.':
    'Vous êtes déconnecté. Connectez-vous, puis rouvrez cette page.',
  'This organization has no GitHub App. Create it from the integrations.':
    'Cette organisation n’a pas d’App GitHub. Créez-la depuis les intégrations.',
  'GitHub no longer accepts this App: it was deleted there, or its key was revoked. Replace it from the integrations.':
    'GitHub n’accepte plus cette App : elle y a été supprimée, ou sa clé révoquée. Remplacez-la depuis les intégrations.',
  'Shipkeep now uses {name}': 'Shipkeep utilise maintenant {name}',
  'The key and the secrets of {name} are erased here. Two steps are left on GitHub:':
    'La clé et les secrets de {name} sont effacés ici. Il reste deux étapes sur GitHub :',
  'Install the new App on repositories': 'Installer la nouvelle App sur des dépôts',
  'Then connect its applications again.': 'Puis reconnectez ses applications.',
  'Open the old App on GitHub': 'Ouvrir l’ancienne App sur GitHub',
  'Delete it there, in its settings.': 'Supprimez-la là-bas, dans ses paramètres.',
  'Replace {name}?': 'Remplacer {name} ?',
  'The name of the App': 'Le nom de l’App',
  'Replace it on GitHub': 'La remplacer sur GitHub',
  'This is not the name of the App.': 'Ce n’est pas le nom de l’App.',
  'The App changed meanwhile. Reload the page, then try again.':
    'L’App a changé entre-temps. Rechargez la page, puis réessayez.',
  'This is not a GitHub account name.': 'Ce n’est pas un nom de compte GitHub.',
  'For an App deleted on GitHub, or whose key may be known to someone else. It stays in place until GitHub has created the new one; Shipkeep then erases its key and its secrets.':
    'Pour une App supprimée sur GitHub, ou dont la clé peut être connue de quelqu’un d’autre. Elle reste en place jusqu’à ce que GitHub ait créé la nouvelle ; Shipkeep efface alors sa clé et ses secrets.',
  'Your applications keep running, and a build under way finishes. A deployment that still has to fetch its repository fails.':
    'Vos applications continuent de tourner, et un build en cours se termine. Un déploiement qui doit encore récupérer son dépôt échoue.',
  'These stop following their repository until you install the new App there and connect them again here:':
    'Celles-ci cessent de suivre leur dépôt jusqu’à ce que vous y installiez la nouvelle App et les reconnectiez ici :',
  'Applications deployed from a repository stop following it until you install the new App there and connect them again here.':
    'Les applications déployées depuis un dépôt cessent de le suivre jusqu’à ce que vous y installiez la nouvelle App et les reconnectiez ici.',
  'The old App stays on your GitHub account: delete it there afterwards.':
    'L’ancienne App reste sur votre compte GitHub : supprimez-la là-bas ensuite.',
  'The applications of the GitHub App could not be read.':
    'Les applications de l’App GitHub n’ont pas pu être lues.',
  'Applications to connect again': 'Applications à reconnecter',
  'They keep running, and no longer follow their repository: the GitHub App was replaced or installed again since. Install it on their repositories, then connect them.':
    'Elles continuent de tourner, mais ne suivent plus leur dépôt : l’App GitHub a été remplacée ou réinstallée depuis. Installez-la sur leurs dépôts, puis reconnectez-les.',
  'Connected again': 'Reconnectée',
  'Connecting…': 'Connexion…',
  'Connect {name} again': 'Reconnecter {name}',
  'Connect again': 'Reconnecter',
  'Only the first 500 applications are listed.':
    'Seules les 500 premières applications sont listées.',
  'The GitHub App changed meanwhile. Try again.': 'L’App GitHub a changé entre-temps. Réessayez.',
  'Back to the integrations': 'Retour aux intégrations',
  'From a GitHub repository': 'Depuis un dépôt GitHub',
  'Its server did not say whether the password was changed. Change it again.':
    "Son serveur n'a pas dit si le mot de passe a été changé. Changez-le à nouveau.",
  'Its server is not connected, and only it can delete this data. Try again once it is back.':
    "Son serveur n'est pas connecté, et lui seul peut supprimer ces données. Réessayez quand il est de retour.",
  'Its server says that its container stopped by itself. The agent starts it again; its last lines say why.':
    "Son serveur dit que son conteneur s'est arrêté de lui-même. L'agent le redémarre ; ses dernières lignes disent pourquoi.",
  'Its shipkeep.yml is the configuration. A push to the branch deploys it, unless the environment is protected.':
    'Son shipkeep.yml est la configuration. Un push sur la branche la déploie, sauf si l’environnement est protégé.',
  'Connect GitHub first: an owner creates the GitHub App from the integrations.':
    'Connectez d’abord GitHub : un propriétaire crée l’App GitHub depuis les intégrations.',
  'Open the integrations': 'Ouvrir les intégrations',
  'The GitHub App reaches no repository yet: install it on the repositories to deploy from.':
    'L’App GitHub n’atteint encore aucun dépôt : installez-la sur les dépôts à déployer.',
  'Path of shipkeep.yml': 'Chemin de shipkeep.yml',
  'Reading the repository…': 'Lecture du dépôt…',
  'Create the GitHub App first, from the integrations.':
    'Créez d’abord l’App GitHub, depuis les intégrations.',
  'The GitHub App is no longer installed there, or GitHub suspended it.':
    'L’App GitHub n’est plus installée là, ou GitHub l’a suspendue.',
  'The GitHub App does not reach this repository: add it to the installation on GitHub.':
    'L’App GitHub n’atteint pas ce dépôt : ajoutez-le à l’installation sur GitHub.',
  'This branch does not exist in the repository.': 'Cette branche n’existe pas dans le dépôt.',
  'The repository has no file at this path on that branch.':
    'Le dépôt n’a pas de fichier à ce chemin sur cette branche.',
  'This is not a branch name Git allows.': 'Git n’accepte pas ce nom de branche.',
  'The path must lead to a .yml or .yaml file in the repository, without .. segments.':
    'Le chemin doit mener à un fichier .yml ou .yaml du dépôt, sans segment « .. ».',
  'The shipkeep.yml in the repository is invalid.': 'Le shipkeep.yml du dépôt est invalide.',
  'An application with this name already exists in the environment.':
    'Une application de ce nom existe déjà dans l’environnement.',
  'Another application already uses one of its domains.':
    'Une autre application utilise déjà l’un de ses domaines.',
  'One of its domains is the control plane’s own address.':
    'L’un de ses domaines est l’adresse du control plane.',
  'This configuration is the {path} of {repository}, on {branch}. A change made here goes to the repository, as a pull request or a commit as the project says; a push to {branch} then deploys it, unless the environment is protected.':
    'Cette configuration est le {path} de {repository}, sur {branch}. Un changement fait ici part dans le dépôt, en pull request ou en commit selon le projet ; un push sur {branch} le déploie ensuite, sauf si l’environnement est protégé.',
  'The file in the repository is not a valid configuration for this application: correct it below, or in the repository.':
    'Le fichier du dépôt n’est pas une configuration valide pour cette application : corrigez-le ci-dessous, ou dans le dépôt.',
  'The file changed in the repository: this application runs the one of commit {applied}, and {branch} is at {head}. A push to {branch} applies it, unless the environment is protected.':
    'Le fichier a changé dans le dépôt : cette application exécute celui du commit {applied}, et {branch} est à {head}. Un push sur {branch} l’applique, sauf si l’environnement est protégé.',
  'The application runs this file, at commit {head}.':
    'L’application exécute ce fichier, au commit {head}.',
  'The file could not be read from the repository.': 'Le fichier n’a pas pu être lu dans le dépôt.',
  'The file changed in the repository since you opened it. Your draft has been kept.':
    'Le fichier a changé dans le dépôt depuis son ouverture. Votre brouillon est conservé.',
  'Load the latest file': 'Charger le dernier fichier',
  'Pull request #{number} opened. Merging it into {branch} deploys the change, unless the environment is protected.':
    'Pull request #{number} ouverte. La fusionner dans {branch} déploie le changement, sauf si l’environnement est protégé.',
  'Committed to {branch}. Its push deploys the change, unless the environment is protected.':
    'Commité sur {branch}. Son push déploie le changement, sauf si l’environnement est protégé.',
  'Changes to write': 'Changements à écrire',
  '− In the repository · + Written': '− Dans le dépôt · + Écrit',
  '⋯ {n} unchanged line': '⋯ {n} ligne inchangée',
  '⋯ {n} unchanged lines': '⋯ {n} lignes inchangées',
  'It is committed to {branch}. If {branch} is protected, a pull request is opened instead.':
    'Il est commité sur {branch}. Si {branch} est protégée, une pull request est ouverte à la place.',
  'It goes to a branch of its own, in a pull request into {branch}.':
    'Il part sur une branche à lui, dans une pull request vers {branch}.',
  'Writing…': 'Écriture…',
  'Commit to {branch}': 'Commiter sur {branch}',
  'Back to editing': 'Revenir à l’édition',
  'This draft leaves the file as it is: there is nothing to write.':
    'Ce brouillon laisse le fichier tel quel : il n’y a rien à écrire.',
  'The latest file is loaded. Your draft is unchanged: review it again.':
    'Le dernier fichier est chargé. Votre brouillon est inchangé : vérifiez-le de nouveau.',
  'The configuration of this application, read from its repository at each push.':
    'La configuration de cette application, lue dans son dépôt à chaque push.',
  'Use from the CLI': 'Utiliser depuis le CLI',
  'Create an API token for this environment': 'Créer un jeton d’API pour cet environnement',
  'Copy organization ID': 'Copier l’identifiant de l’organisation',
  'Copy project ID': 'Copier l’identifiant du projet',
  'Copy environment ID': 'Copier l’identifiant de l’environnement',
  'CLI environment variables': 'Variables d’environnement CLI',
  'Copy export command': 'Copier la commande export',
  'The linked environment is no longer available.': 'L’environnement lié n’est plus disponible.',
  // Terms, privacy policy and data processing agreement (#711).
  'Accept the terms of service to create an account.':
    'Acceptez les conditions d’utilisation pour créer un compte.',
  'I accept the terms of service, version {version}.':
    'J’accepte les conditions d’utilisation, version {version}.',
  'Read the terms of service': 'Lire les conditions d’utilisation',
  'How we process your data: the privacy policy':
    'Comment nous traitons vos données : la politique de confidentialité',
  'Updated terms of service': 'Conditions d’utilisation mises à jour',
  'Read the terms of service of this installation, then accept them to continue. Until then, your account can only sign out, download its data or be deleted.':
    'Lisez les conditions d’utilisation de cette installation, puis acceptez-les pour continuer. D’ici là, votre compte peut seulement se déconnecter, télécharger ses données ou être supprimé.',
  'Not accepting? Download your data or delete your account':
    'Vous n’acceptez pas ? Téléchargez vos données ou supprimez votre compte',
  'An organization you alone own must be deleted before your account. Either accept the terms and delete it from its page, or ask the operator to delete it, servers included, at the address in the privacy policy.':
    'Une organisation dont vous êtes seul propriétaire doit être supprimée avant votre compte. Acceptez les conditions puis supprimez-la depuis sa page, ou demandez à l’opérateur de la supprimer, serveurs compris, à l’adresse indiquée dans la politique de confidentialité.',
  'Terms of service': 'Conditions d’utilisation',
  'Version {version}': 'Version {version}',
  'Accept and continue': 'Accepter et continuer',
  'Signing out did not complete. Try again.': 'La déconnexion n’a pas abouti. Réessayez.',
  'I accept the data processing agreement, version {version}, for this organization.':
    'J’accepte l’accord de traitement des données, version {version}, pour cette organisation.',
  'It covers the personal data your applications send through this service, such as their logs.':
    'Il couvre les données personnelles que vos applications font passer par ce service, comme leurs journaux.',
  'Read the data processing agreement': 'Lire l’accord de traitement des données',
  'The data processing agreement changed': 'L’accord de traitement des données a changé',
  'Until an owner accepts version {version}, this organization does nothing new: no deployment, no new server, no change of settings. What runs keeps running, and everything can still be read.':
    'Tant qu’un propriétaire n’a pas accepté la version {version}, cette organisation ne fait rien de nouveau : aucun déploiement, aucun nouveau serveur, aucun changement de réglages. Ce qui tourne continue de tourner, et tout reste lisible.',
  'Accept for this organization': 'Accepter pour cette organisation',
  'Only an owner of this organization can accept it.':
    'Seul un propriétaire de cette organisation peut l’accepter.',
  'The document changed since this page loaded. Read its current version, then accept it again.':
    'Le document a changé depuis le chargement de cette page. Lisez sa version actuelle, puis acceptez-la de nouveau.',
  'Accept the updated terms of service to continue.':
    'Acceptez les conditions d’utilisation mises à jour pour continuer.',
  'This organization does nothing new until an owner accepts the updated data processing agreement.':
    'Cette organisation ne fait rien de nouveau tant qu’un propriétaire n’a pas accepté l’accord de traitement des données mis à jour.',
  Export: 'Exporter',
  'Export my data': 'Exporter mes données',
  'Your account, its sessions, API tokens, memberships and account events, as JSON. Never a secret. One export an hour.':
    'Votre compte, ses sessions, jetons d’API, adhésions et événements de compte, en JSON. Jamais un secret. Un export par heure.',
  'Your data is downloaded.': 'Vos données sont téléchargées.',
  'Delete my account': 'Supprimer mon compte',
  'It is erased seven days after you ask. Until then, signing in lets you keep it.':
    'Il est effacé sept jours après votre demande. D’ici là, vous connecter vous permet de le garder.',
  'Delete your account?': 'Supprimer votre compte ?',
  'Your email address': 'Votre adresse e-mail',
  'Keep my account': 'Garder mon compte',
  'Your sessions and API tokens end at once, and your memberships go with the account. Type your address to confirm:':
    'Vos sessions et jetons d’API prennent fin aussitôt, et vos adhésions partent avec le compte. Saisissez votre adresse pour confirmer :',
  'You alone own these organizations. Hand each one over to another owner, or delete it, first:':
    'Vous êtes seul propriétaire de ces organisations. Transférez chacune à un autre propriétaire, ou supprimez-la, d’abord :',
  'This account is being deleted. It will be erased on {date}.':
    'Ce compte est en cours de suppression. Il sera effacé le {date}.',
  'This account is being deleted.': 'Ce compte est en cours de suppression.',
  'Keep it to sign in again.': 'Gardez-le pour vous connecter de nouveau.',
  'Your account will be erased on {date}. Until then, signing in offers to keep it.':
    'Votre compte sera effacé le {date}. D’ici là, vous connecter propose de le garder.',
  'This organization is being deleted': 'Cette organisation est en cours de suppression',
  'It will be erased on {date}. Until then, an owner can cancel the deletion.':
    'Elle sera effacée le {date}. D’ici là, un propriétaire peut annuler la suppression.',
  'Delete its GitHub App on GitHub too, if it has one: the App belongs to your GitHub account, and Shipkeep only erases its key.':
    'Supprimez aussi son App GitHub sur GitHub, si elle en a une : l’App appartient à votre compte GitHub, et Shipkeep n’efface que sa clé.',
  'Cancel the deletion': 'Annuler la suppression',
  'It is erased seven days after you ask; until then, an owner can cancel. Remove its servers first: their applications keep running.':
    'Elle est effacée sept jours après votre demande ; d’ici là, un propriétaire peut annuler. Retirez d’abord ses serveurs : leurs applications continuent de tourner.',
  'Only an owner can delete the organization.':
    'Seul un propriétaire peut supprimer l’organisation.',
  'Delete this organization?': 'Supprimer cette organisation ?',
  'The organization’s slug': 'Le slug de l’organisation',
  'Its projects, applications, secrets, images, logs, metrics and audit log are erased with it.':
    'Ses projets, applications, secrets, images, logs, métriques et journal d’audit sont effacés avec elle.',
  'Type its slug to confirm:': 'Saisissez son slug pour confirmer :',
  'Reading its backup storages…': 'Lecture de ses stockages de sauvegarde…',
  'Its backup storages could not be read. If it has one, the backups stay in its bucket, and once the organization is erased, only its recovery key opens them.':
    'Ses stockages de sauvegarde n’ont pas pu être lus. Si elle en a un, les sauvegardes restent dans son bucket, et une fois l’organisation effacée, seule sa clé de récupération les ouvre.',
  'Its backups stay in the buckets of these storages. Once the organization is erased, only the recovery key of each storage opens them:':
    'Ses sauvegardes restent dans les buckets de ces stockages. Une fois l’organisation effacée, seule la clé de récupération de chaque stockage les ouvre :',
  'Backup storages': 'Stockages de sauvegarde',
  'Each key was shown once, when its storage was added. Without it, these backups are lost for good.':
    'Chaque clé a été affichée une seule fois, à l’ajout de son stockage. Sans elle, ces sauvegardes sont perdues pour de bon.',
  'Remove its server first: its applications keep running on it.':
    'Retirez d’abord son serveur : ses applications continuent d’y tourner.',
  'Remove its {n} servers first: their applications keep running on them.':
    'Retirez d’abord ses {n} serveurs : leurs applications continuent d’y tourner.',
  'The organization will be erased in seven days. Until then, you can cancel.':
    'L’organisation sera effacée dans sept jours. D’ici là, vous pouvez annuler.',
  'The deletion is cancelled.': 'La suppression est annulée.',
  'Export this organization': 'Exporter cette organisation',
  'Its members, projects, applications, releases, deployments, servers and audit log, as JSON Lines. Never a secret value. One export an hour.':
    'Ses membres, projets, applications, releases, déploiements, serveurs et journal d’audit, en JSON Lines. Jamais la valeur d’un secret. Un export par heure.',
  'Only an owner can export the organization.':
    'Seul un propriétaire peut exporter l’organisation.',
  'The organization is downloaded.': 'L’organisation est téléchargée.',
  'Git sources and S3 storage shared by the organization.':
    'Sources Git et stockage S3 partagés par l’organisation.',
  'Buckets of your own, where the backups of databases and volumes go. Each one is tested when you save it, and its backups are encrypted before they leave your servers.':
    'Vos propres buckets, où vont les sauvegardes des bases de données et des volumes. Chacun est testé quand vous l’enregistrez, et ses sauvegardes sont chiffrées avant de quitter vos serveurs.',
  'Only owners and administrators of the organization manage its storages.':
    'Seuls les propriétaires et les administrateurs de l’organisation gèrent ses stockages.',
  'The storages could not be read.': 'Les stockages n’ont pas pu être lus.',
  'every environment': 'tous les environnements',
  'no environment': 'aucun environnement',
  'tested {date}': 'testé le {date}',
  'A backup is written there, or restored from there. Delete the storage again once that has ended.':
    "Une sauvegarde y est écrite, ou restaurée depuis ce stockage. Supprimez-le de nouveau une fois que c'est terminé.",
  'Databases are backed up there on a schedule. Remove their schedules, or add another storage and make it the default, first.':
    "Des bases y sont sauvegardées régulièrement. Retirez leurs planifications, ou ajoutez d'abord un autre stockage et faites-en celui par défaut.",
  'Manage {name}': 'Gérer {name}',
  'Bucket and folder': 'Bucket et dossier',
  'Access key': 'Clé d’accès',
  'Old backups': 'Anciennes sauvegardes',
  'removed by the rules of the bucket': 'supprimées par les règles du bucket',
  'removed by Shipkeep': 'supprimées par Shipkeep',
  'Public key': 'Clé publique',
  'Its recovery key was shown once, when the storage was added.':
    'Sa clé de récupération a été affichée une fois, à l’ajout du stockage.',
  'Make default': 'Utiliser par défaut',
  'Make another storage the default before you delete this one.':
    'Choisissez un autre stockage par défaut avant de supprimer celui-ci.',
  'Change {name}': 'Modifier {name}',
  'The endpoint, the bucket and the folder do not change, since backups are found there: another place is another storage.':
    'Le point d’accès, le bucket et le dossier ne changent pas, car les sauvegardes y sont retrouvées : un autre endroit est un autre stockage.',
  'Testing the storage…': 'Test du stockage…',
  'Delete {name}?': 'Supprimer {name} ?',
  'The name of the storage': 'Le nom du stockage',
  'Delete the storage': 'Supprimer le stockage',
  'Type its name to confirm:': 'Saisissez son nom pour confirmer :',
  'Shipkeep forgets its access key and the key that opens its backups. What the bucket holds stays there, and Shipkeep can no longer restore it: only the recovery key you saved opens it.':
    'Shipkeep oublie sa clé d’accès et la clé qui ouvre ses sauvegardes. Ce que contient le bucket y reste, et Shipkeep ne peut plus le restaurer : seule la clé de récupération que vous avez enregistrée l’ouvre.',
  'No storage yet. Scaleway, Backblaze, AWS and every S3-compatible provider work.':
    'Aucun stockage. Scaleway, Backblaze, AWS et tout fournisseur compatible S3 conviennent.',
  'The S3 address your provider gives, without the bucket. HTTPS only.':
    'L’adresse S3 que donne votre fournisseur, sans le bucket. HTTPS uniquement.',
  Bucket: 'Bucket',
  'Folder in the bucket': 'Dossier dans le bucket',
  'The provider wants the bucket in the host name (virtual-hosted style)':
    'Le fournisseur veut le bucket dans le nom d’hôte (style « virtual-hosted »)',
  'Test and save': 'Tester et enregistrer',
  'The test writes a small object in the folder, reads it back and deletes it. With a bucket that removes old backups itself, a key that may not delete leaves it there.':
    'Le test écrit un petit objet dans le dossier, le relit et le supprime. Si le bucket supprime lui-même les anciennes sauvegardes, une clé sans droit de suppression l’y laisse.',
  'Access key ID': 'Identifiant de la clé d’accès',
  'Secret key': 'Clé secrète',
  'Leave both empty to keep the key stored. A new one is tested first.':
    'Laissez les deux vides pour garder la clé enregistrée. Une nouvelle est d’abord testée.',
  'A key for this bucket only. It is encrypted, never shown again and never sent to a server.':
    'Une clé pour ce bucket seulement. Elle est chiffrée, jamais réaffichée et jamais envoyée à un serveur.',
  'The bucket removes old backups itself': 'Le bucket supprime lui-même les anciennes sauvegardes',
  'For a bucket with a lifecycle rule or Object Lock. The key then needs no permission to delete.':
    'Pour un bucket avec une règle de cycle de vie ou Object Lock. La clé n’a alors pas besoin du droit de supprimer.',
  'The endpoint is an https:// address without credentials, such as https://s3.fr-par.scw.cloud.':
    'Le point d’accès est une adresse https:// sans identifiants, comme https://s3.fr-par.scw.cloud.',
  'This is not a region. Write it as the provider does, like fr-par.':
    'Ce n’est pas une région. Écrivez-la comme le fournisseur, par exemple fr-par.',
  'A bucket name has 3 to 63 lowercase letters, digits, dots or hyphens.':
    'Un nom de bucket a 3 à 63 lettres minuscules, chiffres, points ou tirets.',
  'The folder is empty or a path such as shipkeep/, of letters, digits, dots, dashes and underscores. No part of it starts with a dot.':
    'Le dossier est vide ou un chemin comme shipkeep/, fait de lettres, chiffres, points, tirets et tirets bas. Aucune de ses parties ne commence par un point.',
  'Use 1 to 64 visible characters for the name.':
    'Utilisez 1 à 64 caractères visibles pour le nom.',
  'This is not an access key ID. Copy it again from your provider.':
    'Ce n’est pas un identifiant de clé d’accès. Copiez-le de nouveau chez votre fournisseur.',
  'This is not a secret key. Copy it again, without spaces.':
    'Ce n’est pas une clé secrète. Copiez-la de nouveau, sans espaces.',
  'Give the access key ID and the secret key together.':
    'Donnez ensemble l’identifiant de la clé d’accès et la clé secrète.',
  'This endpoint is not at a public address. For a storage on a private network, the operator of this installation must open it first.':
    'Ce point d’accès n’est pas à une adresse publique. Pour un stockage sur un réseau privé, l’opérateur de cette installation doit d’abord l’ouvrir.',
  'The storage does not answer at this endpoint. Check its name, its port and its network.':
    'Le stockage ne répond pas à ce point d’accès. Vérifiez son nom, son port et son réseau.',
  'The certificate of the storage is not trusted, has expired or is for another name.':
    'Le certificat du stockage n’est pas reconnu, a expiré ou porte un autre nom.',
  'The storage answers with a redirection. Check the endpoint and the region.':
    'Le stockage répond par une redirection. Vérifiez le point d’accès et la région.',
  'The storage refused this key. Check the key ID, the secret key and the region.':
    'Le stockage a refusé cette clé. Vérifiez l’identifiant, la clé secrète et la région.',
  'The storage has no bucket with this name. Check the bucket and the region.':
    'Le stockage n’a pas de bucket de ce nom. Vérifiez le bucket et la région.',
  'This storage does not accept uploads in several parts, which every backup needs.':
    'Ce stockage n’accepte pas les envois en plusieurs parties, dont chaque sauvegarde a besoin.',
  'This key may not write in this folder of the bucket. Allow it s3:PutObject there.':
    'Cette clé ne peut pas écrire dans ce dossier du bucket. Donnez-lui s3:PutObject à cet endroit.',
  'This key may not list the uploads it started in this folder of the bucket. Allow it s3:ListMultipartUploadParts there, and s3:ListBucketMultipartUploads on the bucket.':
    'Cette clé ne peut pas lister les envois qu’elle a commencés dans ce dossier du bucket. Donnez-lui s3:ListMultipartUploadParts à cet endroit, et s3:ListBucketMultipartUploads sur le bucket.',
  'This key may not give up an upload it started in this folder of the bucket. Allow it s3:AbortMultipartUpload there.':
    'Cette clé ne peut pas abandonner un envoi qu’elle a commencé dans ce dossier du bucket. Donnez-lui s3:AbortMultipartUpload à cet endroit.',
  'This key may not read what it wrote in this folder of the bucket. Allow it s3:GetObject there.':
    'Cette clé ne peut pas lire ce qu’elle a écrit dans ce dossier du bucket. Donnez-lui s3:GetObject à cet endroit.',
  'This key may not delete what it wrote in this folder of the bucket. Allow it s3:DeleteObject there, or let the bucket remove old backups.':
    'Cette clé ne peut pas supprimer ce qu’elle a écrit dans ce dossier du bucket. Donnez-lui s3:DeleteObject à cet endroit, ou laissez le bucket supprimer les anciennes sauvegardes.',
  'The storage did not give back what was written to it.':
    'Le stockage n’a pas rendu ce qui y avait été écrit.',
  'The storage answered with an error. Try again in a moment.':
    'Le stockage a répondu par une erreur. Réessayez dans un instant.',
  'Another storage is being tested. Try again in a moment.':
    'Un autre stockage est en cours de test. Réessayez dans un instant.',
  'Another storage has this name. Choose another one.':
    'Un autre stockage porte ce nom. Choisissez-en un autre.',
  'This organization already has 20 storages. Delete one first.':
    'Cette organisation a déjà 20 stockages. Supprimez-en un d’abord.',
  'This is the default storage. Make another one the default first.':
    'C’est le stockage par défaut. Choisissez-en d’abord un autre.',
  'This storage changed in the meantime. The list is up to date: try again.':
    'Ce stockage a changé entre-temps. La liste est à jour : réessayez.',
  'The answer was lost. If the storage is in the list now, delete it and add it again: its recovery key is shown only when it is added.':
    'La réponse a été perdue. Si le stockage est maintenant dans la liste, supprimez-le et ajoutez-le de nouveau : sa clé de récupération n’est affichée qu’à l’ajout.',
  'Save the recovery key of {name}': 'Enregistrez la clé de récupération de {name}',
  'It is shown once. It opens every backup sent to this storage, without Shipkeep. If this control plane is lost, nothing else does. Keep it somewhere else, as you would a master password.':
    'Elle n’est affichée qu’une fois. Elle ouvre toutes les sauvegardes envoyées à ce stockage, sans Shipkeep. Si ce plan de contrôle est perdu, rien d’autre ne les ouvre. Gardez-la ailleurs, comme un mot de passe principal.',
  'Opening a backup by hand takes age 1.3 or later.':
    'Ouvrir une sauvegarde à la main demande age 1.3 ou plus récent.',
  'Recovery key': 'Clé de récupération',
  'Download as a file': 'Télécharger en fichier',
  'I saved the recovery key outside this installation.':
    'J’ai enregistré la clé de récupération hors de cette installation.',
  Required: 'Requis',
  'Your account has a second factor: the code your app shows, or a recovery code.':
    'Votre compte a un second facteur : le code que montre votre application, ou un code de récupération.',
  'Your account has a second factor: the code your app shows.':
    'Votre compte a un second facteur : le code que montre votre application.',
  'These apps use this database:': 'Ces apps utilisent cette base :',
  'Remove it from their configuration and deploy them, or stop them, then delete it.':
    'Retirez-la de leur configuration et déployez-les, ou arrêtez-les, puis supprimez-la.',
  'last deployment: {state}': 'dernier déploiement : {state}',
  'A token changes things at one level. Other levels offer:':
    "Un jeton ne modifie qu'à un seul niveau. Les autres niveaux offrent :",
  'To deploy from a connected repository, or for an AI assistant, add:':
    'Pour déployer un dépôt connecté, ou pour un assistant IA, ajoutez :',
  'Read its project': 'Lire son projet',
  'Read the organization, with the repositories it connected':
    "Lire l'organisation, avec les dépôts qu'elle a connectés",
  'With All projects:': 'Avec « Tous les projets » :',
  'With a project and All environments:': 'Avec un projet et « Tous les environnements » :',
  'With an environment:': 'Avec un environnement :',
  'Its page shows its address once it is deployed.':
    'Sa page affiche son adresse une fois l’application déployée.',
  'No server is ready to run it: add one first, or its deployment fails.':
    'Aucun serveur n’est prêt à l’exécuter : ajoutez-en un d’abord, sinon son déploiement échoue.',
  'Its address depends on the server that runs it: HTTPS where the server has a domain for applications, a test address in plain HTTP elsewhere.':
    'Son adresse dépend du serveur qui l’exécute : en HTTPS là où le serveur a un domaine pour les applications, une adresse de test en HTTP simple ailleurs.',
  'It answers in HTTPS, under {domain}.': 'Elle répond en HTTPS, sous {domain}.',
  'It answers in HTTPS, under the domain of the server that runs it.':
    'Elle répond en HTTPS, sous le domaine du serveur qui l’exécute.',
  'It answers on a test address in plain HTTP: nothing is encrypted. Give the server a domain for applications to have HTTPS.':
    'Elle répond sur une adresse de test en HTTP simple : rien n’est chiffré. Donnez au serveur un domaine pour les applications pour avoir le HTTPS.',
  'It gets no address: its server has no public address yet.':
    'Elle n’aura pas d’adresse : son serveur n’a pas encore d’adresse publique.',
  'Choose its Dockerfile.': 'Choisissez son Dockerfile.',
  'Name it with 3 to 40 lowercase letters, digits and hyphens, starting with a letter and ending with a letter or digit.':
    'Donnez-lui un nom de 3 à 40 minuscules, chiffres et tirets, en commençant par une lettre et en terminant par une lettre ou un chiffre.',
  'Give the port it listens on, from 1 to 65535.':
    'Indiquez le port sur lequel elle écoute, de 1 à 65535.',
  'Its start command has a quote that is never closed.':
    'Sa commande de démarrage a un guillemet qui n’est jamais fermé.',
  'Say how it starts.': 'Indiquez comment elle démarre.',
  'Fill in or leave out {n} variable.': 'Remplissez ou écartez {n} variable.',
  'Fill in or leave out {n} variables.': 'Remplissez ou écartez {n} variables.',
  'Give at most {n} secrets here: the environment takes the others later.':
    'Donnez au plus {n} secrets ici : l’environnement recevra les autres ensuite.',
  'Name the project.': 'Donnez un nom au projet.',
  'Name the environment with lowercase letters, digits and hyphens, a letter first.':
    'Nommez l’environnement avec des minuscules, des chiffres et des tirets, en commençant par une lettre.',
  'Its Dockerfile names several: choose the one visitors reach':
    'Son Dockerfile en nomme plusieurs : choisissez celui que les visiteurs atteignent',
  'Its Dockerfile names none: the one it listens on, in its container':
    'Son Dockerfile n’en nomme aucun : celui sur lequel elle écoute, dans son conteneur',
  'From EXPOSE in its Dockerfile': 'D’après EXPOSE dans son Dockerfile',
  'The usual one of its language, given to it in PORT':
    'Celui d’usage pour son langage, qui lui est donné dans PORT',
  'The one its server listens on': 'Celui sur lequel son serveur écoute',
  'The application': 'L’application',
  'This directory has several Dockerfiles.': 'Ce répertoire a plusieurs Dockerfiles.',
  'Choose its Dockerfile': 'Choisir son Dockerfile',
  'From its Dockerfile': 'D’après son Dockerfile',
  '{language}, built without a Dockerfile by Railpack':
    '{language}, construit sans Dockerfile par Railpack',
  'Ports found': 'Ports trouvés',
  'Nothing in the repository says how it starts. No shell reads it: quote an argument that has a space':
    'Rien dans le dépôt ne dit comment elle démarre. Aucun shell ne la lit : mettez entre guillemets un argument qui contient une espace',
  'Without one, only the other applications of its environment reach it':
    'Sans elle, seules les autres applications de son environnement l’atteignent',
  'Open {name}': 'Ouvrir {name}',
  'Data it keeps': 'Données qu’elle garde',
  'Its Dockerfile keeps files there. In a volume, they outlive each deployment, which then stops the application for a moment':
    'Son Dockerfile garde des fichiers à cet endroit. Dans un volume, ils survivent à chaque déploiement, qui arrête alors l’application un instant',
  'Keep {path} in a volume': 'Garder {path} dans un volume',
  'in a volume': 'dans un volume',
  'lost at each deployment': 'perdu à chaque déploiement',
  'the root': 'la racine',
  'Its shipkeep.yml has another name?': 'Son shipkeep.yml a un autre nom ?',
  'Give its path': 'Indiquez son chemin',
  '{n} name or path that shipkeep.yml cannot hold was left out.':
    '{n} nom ou chemin que shipkeep.yml ne peut pas contenir a été écarté.',
  '{n} names or paths that shipkeep.yml cannot hold were left out.':
    '{n} noms ou chemins que shipkeep.yml ne peut pas contenir ont été écartés.',
  'Create the project and its environment': 'Créer le projet et son environnement',
  'Create the environment': 'Créer l’environnement',
  'Commit {path} to {branch}': 'Écrire {path} sur {branch} par un commit',
  'Open a pull request that adds {path}': 'Ouvrir une pull request qui ajoute {path}',
  'Build that commit and deploy it': 'Construire ce commit et le déployer',
  'Then deploy each push to {branch}': 'Ensuite, déployer chaque push sur {branch}',
  'Then hold each push to {branch} for an administrator':
    'Ensuite, garder chaque push sur {branch} en attente d’un administrateur',
  'Once the pull request is merged, deploy each push to {branch}':
    'Une fois la pull request fusionnée, déployer chaque push sur {branch}',
  'Once the pull request is merged, hold each push to {branch} for an administrator':
    'Une fois la pull request fusionnée, garder chaque push sur {branch} en attente d’un administrateur',
  'Has a shipkeep.yml': 'A un shipkeep.yml',
  'A pull request': 'Une pull request',
  'It deploys at once. Pushes deploy once you have merged the pull request.':
    'Le déploiement part tout de suite. Les push déploient une fois la pull request fusionnée.',
  'A commit on the branch': 'Un commit sur la branche',
  'Nothing to merge: the file is on the branch, and the next push deploys.':
    'Rien à fusionner : le fichier est sur la branche, et le prochain push déploie.',
  'Where it goes': 'Où elle va',
  'Choose a project': 'Choisir un projet',
  'A new project': 'Un nouveau projet',
  'Its name': 'Son nom',
  'Its identifier: {slug}': 'Son identifiant : {slug}',
  'It needs a letter at least.': 'Il lui faut au moins une lettre.',
  'A new environment': 'Un nouvel environnement',
  'Deploy each push': 'Déployer chaque push',
  'A push to the branch deploys at once. Everybody who can push there decides what runs.':
    'Un push sur la branche déploie aussitôt. Toute personne qui peut y pousser décide de ce qui tourne.',
  'The environment is protected: a push waits until an administrator deploys it.':
    'L’environnement est protégé : un push attend qu’un administrateur le déploie.',
  'This project writes to its repositories with a commit on the branch.':
    'Ce projet écrit dans ses dépôts par un commit sur la branche.',
  'This project writes to its repositories with a pull request.':
    'Ce projet écrit dans ses dépôts par une pull request.',
  'How Shipkeep writes shipkeep.yml in the repository':
    'Comment Shipkeep écrit shipkeep.yml dans le dépôt',
  'No application was found in this directory: neither a Dockerfile nor a language Shipkeep knows.':
    'Aucune application trouvée dans ce répertoire : ni Dockerfile, ni langage connu de Shipkeep.',
  'This Dockerfile is no longer in the repository: read it again to choose another one.':
    'Ce Dockerfile n’est plus dans le dépôt : relisez-le pour en choisir un autre.',
  'A shipkeep.yml appeared in this directory meanwhile. Read the repository again: it is used as it is.':
    'Un shipkeep.yml est apparu entre-temps dans ce répertoire. Relisez le dépôt : il sera utilisé tel quel.',
  'This directory no longer has a shipkeep.yml. Read the repository again.':
    'Ce répertoire n’a plus de shipkeep.yml. Relisez le dépôt.',
  'A project with this name already exists. Choose another name, or choose the existing one.':
    'Un projet porte déjà ce nom. Choisissez un autre nom, ou choisissez le projet existant.',
  'The project has an environment with this name already. Choose another name, or choose the existing one.':
    'Le projet a déjà un environnement de ce nom. Choisissez un autre nom, ou choisissez l’environnement existant.',
  'Its shipkeep.yml needs secrets this environment does not have yet: fill them in.':
    'Son shipkeep.yml a besoin de secrets que cet environnement n’a pas encore : remplissez-les.',
  'Its shipkeep.yml needs secrets this environment does not have yet: add them, then try again.':
    'Son shipkeep.yml a besoin de secrets que cet environnement n’a pas encore : ajoutez-les, puis réessayez.',
  'Another person set some of these secrets meanwhile. The values of the environment are used: check them, then deploy.':
    'Quelqu’un d’autre a défini certains de ces secrets entre-temps. Les valeurs de l’environnement sont utilisées : vérifiez-les, puis déployez.',
  'The environment has no database with that name.':
    'L’environnement n’a pas de base de données de ce nom.',
  'A database it uses is not running. Start it, then deploy.':
    'Une base de données qu’elle utilise ne tourne pas. Démarrez-la, puis déployez.',
  'Repositories are read at most 10 times a minute. Wait a moment, then read it again.':
    'Les dépôts sont lus au plus 10 fois par minute. Patientez un instant, puis relisez-le.',
  'GitHub refused the change: a rule of the repository forbids it, or the GitHub App may not write there.':
    'GitHub a refusé la modification : une règle du dépôt l’interdit, ou l’App GitHub n’a pas le droit d’y écrire.',
  'The branch changed while its shipkeep.yml was being written.':
    'La branche a changé pendant l’écriture de son shipkeep.yml.',
  'The branch has a shipkeep.yml already. Try again to deploy that one.':
    'La branche a déjà un shipkeep.yml. Réessayez pour déployer celui-là.',
  'GitHub gave no clear answer. Try again: a file that was written after all is used as it is.':
    'GitHub n’a pas donné de réponse claire. Réessayez : si le fichier a été écrit malgré tout, il est utilisé tel quel.',
  'Its shipkeep.yml could not be written on GitHub.':
    'Son shipkeep.yml n’a pas pu être écrit sur GitHub.',
  'A variable has a name in capital letters, digits and _, not starting with a digit.':
    'Une variable a un nom en majuscules, chiffres et _, qui ne commence pas par un chiffre.',
  'This variable is in the list already.': 'Cette variable est déjà dans la liste.',
  'PORT follows the port above.': 'PORT suit le port ci-dessus.',
  'Paste a .env': 'Coller un .env',
  'Its shipkeep.yml names these secrets. Their values are kept encrypted here, never in the repository.':
    'Son shipkeep.yml nomme ces secrets. Leurs valeurs sont gardées chiffrées ici, jamais dans le dépôt.',
  'A secret is kept encrypted here, never in the repository. A plain value is written in shipkeep.yml, where everybody who reads the file sees it.':
    'Un secret est gardé chiffré ici, jamais dans le dépôt. Une valeur en clair est écrite dans shipkeep.yml, où toute personne qui lit le fichier la voit.',
  'The content of your .env. It is read in this page, and sent only when you deploy.':
    'Le contenu de votre .env. Il est lu dans cette page, et envoyé seulement quand vous déployez.',
  'Fill in the variables': 'Remplir les variables',
  '{n} variable filled in.': '{n} variable remplie.',
  '{n} variables filled in.': '{n} variables remplies.',
  '{n} name was left out: capital letters, digits and _ only.':
    '{n} nom écarté : majuscules, chiffres et _ seulement.',
  '{n} names were left out: capital letters, digits and _ only.':
    '{n} noms écartés : majuscules, chiffres et _ seulement.',
  Secret: 'Secret',
  'Where {name} comes from': 'D’où vient {name}',
  'Plain value': 'Valeur en clair',
  'Left out': 'Écartée',
  'The environment has it already': 'L’environnement l’a déjà',
  'Choose a database': 'Choisir une base',
  'The application does not get it': 'L’application ne la reçoit pas',
  'Leave out the empty one': 'Écarter celle qui est vide',
  'Leave out the {n} empty ones': 'Écarter les {n} vides',
  'Name of a variable': 'Nom d’une variable',
  'Read it now': 'Le lire maintenant',
  'Open a new pull request': 'Ouvrir une nouvelle pull request',
  'The shipkeep.yml of this application': 'Le shipkeep.yml de cette application',
  'Writing {path} on GitHub. This takes a few seconds.':
    'Écriture de {path} sur GitHub. Cela prend quelques secondes.',
  'Merge pull request #{number}, which adds {path} to {branch}: each push to {branch} then deploys, unless the environment is protected.':
    'Fusionnez la pull request #{number}, qui ajoute {path} à {branch} : chaque push sur {branch} déploiera alors, sauf si l’environnement est protégé.',
  'Pull request #{number} is merged, and GitHub has not announced it to Shipkeep yet.':
    'La pull request #{number} est fusionnée, et GitHub ne l’a pas encore annoncé à Shipkeep.',
  'Pull request #{number} was closed without being merged.':
    'La pull request #{number} a été fermée sans être fusionnée.',
  'The pull request that adds {path} is no longer on GitHub.':
    'La pull request qui ajoute {path} n’est plus sur GitHub.',
  'Until {branch} has this file, a push to it deploys nothing. You can also add the file yourself.':
    'Tant que {branch} n’a pas ce fichier, un push n’y déploie rien. Vous pouvez aussi ajouter le fichier vous-même.',
  'See the file': 'Voir le fichier',
  '{branch} does not have this file yet. It can be changed here once it does.':
    '{branch} n’a pas encore ce fichier. Il pourra être modifié ici dès qu’elle l’aura.',
  'Choose a repository': 'Choisir un dépôt',
  'Search the repositories': 'Rechercher dans les dépôts',
  'No repository has this name.': 'Aucun dépôt ne porte ce nom.',
  '{n} more: search for it.': '{n} de plus : cherchez-le.',
  '{n} more: search for them.': '{n} de plus : cherchez-les.',
  'One is missing?': 'Il en manque un ?',
  'Give the GitHub App access to it': 'Donnez-y accès à l’App GitHub',
  'Deploy a repository': 'Déployer un dépôt',
  'Shipkeep reads it, says what it found, and asks only for what it could not find.':
    'Shipkeep le lit, dit ce qu’il a trouvé, et ne demande que ce qu’il n’a pas pu trouver.',
  'Reading the repositories on GitHub…': 'Lecture des dépôts sur GitHub…',
  'Connect GitHub first': 'Connectez d’abord GitHub',
  'Connect GitHub': 'Connecter GitHub',
  Read: 'Lire',
  'Another repository': 'Un autre dépôt',
  'Reading {name} through GitHub. Nothing is cloned, and nothing of it runs…':
    'Lecture de {name} par GitHub. Rien n’est cloné, et rien de ce dépôt ne s’exécute…',
  'This repository is too large to be listed: only its root was read. For an application in another directory, write its shipkeep.yml there, then add it by its path from the page of its environment.':
    'Ce dépôt est trop grand pour être listé : seule sa racine a été lue. Pour une application dans un autre répertoire, écrivez-y son shipkeep.yml, puis ajoutez-la par son chemin depuis la page de son environnement.',
  'You may not deploy there, or it no longer exists. Choose another project or environment.':
    'Vous ne pouvez pas déployer à cet endroit, ou il n’existe plus. Choisissez un autre projet ou un autre environnement.',
  'You have no project to deploy in yet. An administrator of the organization gives you a role in one.':
    'Vous n’avez pas encore de projet où déployer. Un administrateur de l’organisation vous donne un rôle dans l’un d’eux.',
  'Its shipkeep.yml backs a volume up, and the organization has no backup storage: an administrator adds one first.':
    'Son shipkeep.yml sauvegarde un volume, et l’organisation n’a pas de stockage de sauvegarde : un administrateur en ajoute un d’abord.',
  'Reading the environments…': 'Lecture des environnements…',
  'The environments of this project could not be read.':
    'Les environnements de ce projet n’ont pas pu être lus.',
  'This repository has several applications': 'Ce dépôt a plusieurs applications',
  'Choose the one to deploy. Come back for the others: each has its own shipkeep.yml.':
    'Choisissez celle à déployer. Revenez pour les autres : chacune a son propre shipkeep.yml.',
  '{n} more is not listed: type its directory below.':
    '{n} de plus n’est pas listée : saisissez son répertoire ci-dessous.',
  '{n} more are not listed: type their directory below.':
    '{n} de plus ne sont pas listées : saisissez leur répertoire ci-dessous.',
  'Nothing to deploy was found: neither a Dockerfile, nor a shipkeep.yml, nor a language Shipkeep knows. If the application is in another directory, type it below.':
    'Rien à déployer n’a été trouvé : ni Dockerfile, ni shipkeep.yml, ni langage connu de Shipkeep. Si l’application est dans un autre répertoire, saisissez-le ci-dessous.',
  '{language} was recognised, and Shipkeep does not build it by itself yet. Add a Dockerfile to the repository, then read it again.':
    '{language} a été reconnu, et Shipkeep ne sait pas encore le construire seul. Ajoutez un Dockerfile au dépôt, puis relisez-le.',
  'Nothing says how to build this directory. Add a Dockerfile to it, then read the repository again.':
    'Rien ne dit comment construire ce répertoire. Ajoutez-y un Dockerfile, puis relisez le dépôt.',
  'It has a Compose file, which Shipkeep does not deploy yet. Each application is deployed on its own, and databases are created from New resource.':
    'Il a un fichier Compose, que Shipkeep ne déploie pas encore. Chaque application se déploie seule, et les bases de données se créent depuis Nouvelle ressource.',
  'The application is in another directory': 'L’application est dans un autre répertoire',
  Directory: 'Répertoire',
  'Read this directory': 'Lire ce répertoire',
  'It has a shipkeep.yml, which is used as it is. Nothing is written to the repository.':
    'Il a un shipkeep.yml, qui est utilisé tel quel. Rien n’est écrit dans le dépôt.',
  'The shipkeep.yml that is written': 'Le shipkeep.yml qui sera écrit',
  'What happens next': 'Ce qui va se passer',
  'Before that': 'Avant cela',
  'Read the repository again': 'Relire le dépôt',
  'Creating the application. Its deployment opens in a moment.':
    'Création de l’application. Son déploiement s’ouvre dans un instant.',
  'Writing shipkeep.yml on GitHub. The deployment opens in a moment.':
    'Écriture de shipkeep.yml sur GitHub. Le déploiement s’ouvre dans un instant.',
  'No record answers under this domain yet. A new one can take a few minutes to be seen.':
    'Aucun enregistrement ne répond encore sous ce domaine. Un nouveau peut mettre quelques minutes à être visible.',
  'The record leads to a private address, which visitors cannot reach.':
    'L’enregistrement mène à une adresse privée, que les visiteurs ne peuvent pas atteindre.',
  'The DNS lookup failed, so nothing says where this domain leads.':
    'La recherche DNS a échoué : rien ne dit où mène ce domaine.',
  'The record leads to this server.': 'L’enregistrement mène à ce serveur.',
  'The record leads to {addresses}: one of them is not this server.':
    'L’enregistrement mène à {addresses} : l’une d’elles n’est pas ce serveur.',
  'The record leads to {addresses}, not to this server. A proxy in front of it can explain that.':
    'L’enregistrement mène à {addresses}, pas à ce serveur. Un proxy placé devant lui peut l’expliquer.',
  'The record leads to {addresses}. This server has no public address to compare it with.':
    'L’enregistrement mène à {addresses}. Ce serveur n’a pas d’adresse publique à laquelle le comparer.',
  'Enter a full name such as apps.example.com.':
    'Saisissez un nom complet, comme apps.example.com.',
  'The control plane answers at this domain or under it: applications need another one.':
    'Le plan de contrôle répond à ce domaine ou sous lui : il en faut un autre pour les applications.',
  'Another server of the organization has this domain already.':
    'Un autre serveur de l’organisation a déjà ce domaine.',
  'The domain of this server changed meanwhile: reload the page to see it.':
    'Le domaine de ce serveur a changé entre-temps : rechargez la page pour le voir.',
  'Domain for the applications of {name}': 'Domaine des applications de {name}',
  'Create one DNS record, once. Each application of this server that asks for an address then gets one in HTTPS, such as web.apps.example.com.':
    'Créez un enregistrement DNS, une seule fois. Chaque application de ce serveur qui demande une adresse en reçoit alors une en HTTPS, comme web.apps.example.com.',
  'This server has no public address yet, and the record needs one.':
    'Ce serveur n’a pas encore d’adresse publique, et l’enregistrement en a besoin.',
  'The record to create where this domain is managed':
    'L’enregistrement à créer là où ce domaine est géré',
  'Copy {value}': 'Copier {value}',
  'Each address gets its own certificate, and certificates are public: anyone can read the names of the applications in them.':
    'Chaque adresse a son propre certificat, et les certificats sont publics : tout le monde peut y lire les noms des applications.',
  'Applications already deployed change address at their next deployment.':
    'Les applications déjà déployées changent d’adresse à leur prochain déploiement.',
  'Checking the record…': 'Vérification de l’enregistrement…',
  'Save it anyway': 'Enregistrer quand même',
  'Check and save': 'Vérifier et enregistrer',
  'Check the record': 'Vérifier l’enregistrement',
  'Confirm the removal': 'Confirmer le retrait',
  'Remove the domain': 'Retirer le domaine',
  'Without it, an application that asks for an address gets a test one in plain HTTP at its next deployment.':
    'Sans lui, une application qui demande une adresse en reçoit une de test, en HTTP simple, à son prochain déploiement.',
  'Use this address': 'Utiliser cette adresse',
  'where its agent connects from': 'd’où son agent se connecte',
  'where the name of the control plane leads': 'où mène le nom du plan de contrôle',
  'Domain for applications': 'Domaine des applications',
  'Edit the domain for the applications of {name}':
    'Modifier le domaine des applications de {name}',
  'None: they get a test address in plain HTTP':
    'Aucun : elles reçoivent une adresse de test en HTTP simple',
  'Shipkeep reads it, proposes its shipkeep.yml and deploys it. Public or private, through the organization’s GitHub App.':
    'Shipkeep le lit, propose son shipkeep.yml et le déploie. Public ou privé, par l’App GitHub de l’organisation.',
  'Choose where applications come from': 'Choisir d’où viennent les applications',
  'GitHub is connected.': 'GitHub est connecté.',
  'Connect GitHub to deploy your repositories. Public images need nothing, and a private registry is stored once.':
    'Connectez GitHub pour déployer vos dépôts. Les images publiques ne demandent rien, et un registre privé s’enregistre une seule fois.',
  'Choose a repository: Shipkeep reads it, says what it found and asks only for the rest.':
    'Choisissez un dépôt : Shipkeep le lit, dit ce qu’il a trouvé et ne demande que le reste.',
  'From a repository, an image or a shipkeep.yml.':
    'Depuis un dépôt, une image ou un shipkeep.yml.',
  'Automatic address': 'Adresse automatique',
  'Under the domain of the server that runs it, or a test address in plain HTTP when it has none':
    'Sous le domaine du serveur qui l’exécute, ou une adresse de test en HTTP simple quand il n’en a pas',
  'Where the image comes from: a registry, or a build of its repository.':
    'D’où vient l’image : un registre, ou une construction de son dépôt.',
  'No address yet: it gets one with its next deployment, if its server has a public address.':
    'Pas encore d’adresse : elle en reçoit une à son prochain déploiement, si son serveur a une adresse publique.',
  'No address: only the other applications of its environment reach it. Turn on the automatic address, or add a domain.':
    'Pas d’adresse : seules les autres applications de son environnement l’atteignent. Activez l’adresse automatique, ou ajoutez un domaine.',
  'No check is declared: a new replica receives traffic once its exposed port answers, and the deployment fails if nothing does.':
    'Aucun contrôle n’est déclaré : une nouvelle réplique reçoit le trafic dès que son port exposé répond, et le déploiement échoue si rien ne répond.',
  'A server presents itself': 'Un serveur se présente',
  'Two servers present themselves': 'Deux serveurs se présentent',
  'Several servers present themselves': 'Plusieurs serveurs se présentent',
  'Installing {name}': 'Installation de {name}',
  '{name} is ready': '{name} est prêt',
  '{name} is ready, but closed to visitors': '{name} est prêt, mais fermé aux visiteurs',
  'This command is over': 'Cette commande ne sert plus',
  'Add a server with a token': 'Ajouter un serveur avec un jeton',
  'Use a token instead': 'Utiliser plutôt un jeton',
  Steps: 'Étapes',
  Confirmation: 'Confirmation',
  Installation: 'Installation',
  'Run these lines on the server: Ubuntu 24.04, with an account that can use sudo.':
    'Lancez ces lignes sur le serveur : un Ubuntu 24.04, avec un compte qui peut utiliser sudo.',
  'Read the script': 'Lire le script',
  'No secret in it. It works until {time}.': 'Aucun secret dedans. Valable jusqu’à {time}.',
  'It works until {time}.': 'Elle sert jusqu’à {time}.',
  'What the command does': 'Ce que fait la commande',
  'Where the server is': 'Où est le serveur',
  'I have a server': 'J’ai un serveur',
  'Create a server': 'Créer un serveur',
  'Another provider': 'Autre hébergeur',
  // The catalogue of a provider, and who is paid.
  '{percent}% off': '−{percent} %',
  '40% off for 6 months': '−40 % pendant 6 mois',
  '20% off your first server': '−20 % sur votre premier serveur',
  'With the code, the first 6 months': 'Avec le code, les 6 premiers mois',
  'With the code, the first month': 'Avec le code, le premier mois',
  'On monthly plans, once per account. It does not combine with their other offers.':
    'Sur les offres au mois, une fois par compte. Ne se cumule pas avec leurs autres offres.',
  'For new customers, on their first VPS order.':
    'Pour les nouveaux clients, sur leur premier achat de VPS.',
  'Copy the code {code}': 'Copier le code {code}',
  'Code copied.': 'Code copié.',
  'Enter the code when you pay.': 'Entrez le code au moment de payer.',
  'Offers of the day': 'Offres du moment',
  'From {price} a month, IPv4 address not included':
    'À partir de {price} par mois, sans l’adresse IPv4',
  'Ordered here, installed by Shipkeep.': 'Acheté ici, installé par Shipkeep.',
  'Ordered on their site, then one command to run.':
    'Acheté sur leur site, puis une commande à lancer.',
  'Enzonic and is*hosting sponsor Shipkeep. Any other host works too: see “Another provider”.':
    'Enzonic et is*hosting soutiennent Shipkeep. Tout autre hébergeur convient aussi : voir « Autre hébergeur ».',
  'I already have it: show the command': 'Je l’ai déjà acheté : voir la commande à lancer',
  'See their page': 'Voir leur page',
  'Every month, without the IPv4 address': 'Chaque mois, sans l’adresse IPv4',
  'Prices without the IPv4 address that your visitors need: the order page says what it adds, and any tax. Read on {date}; what counts is their page.':
    'Prix sans l’adresse IPv4 dont vos visiteurs ont besoin : leur page d’achat dit ce qu’elle ajoute, et les taxes s’il y en a. Relevés le {date} ; c’est leur page qui fait foi.',
  '{model} at {price} a month': '{model} à {price} par mois',
  '{model} at {price} a month, without the IPv4 address':
    '{model} à {price} par mois, sans l’adresse IPv4',
  'Order at {host}': 'Acheter chez {host}',
  'Connect {host} to order it': 'Relier {host} pour l’acheter',
  'The server you ordered there': 'Le serveur que vous y avez acheté',
  'Finish the order on their page, with:': 'Terminez l’achat sur leur page, avec :',
  'Connect Hetzner, once': 'Relier Hetzner, une seule fois',
  'Another Hetzner key': 'Une autre clé Hetzner',
  'Hosting provider': 'Hébergeur',
  'From {price} a month': 'À partir de {price} par mois',
  'Europe, United States, Singapore': 'Europe, États-Unis, Singapour',
  'Europe, United States, Asia': 'Europe, États-Unis, Asie',
  'More than 40 locations': 'Plus de 40 emplacements',
  'With 4 GB of memory, it also builds your applications. 2 GB is enough to run ready-made images.':
    'Avec 4 Go de mémoire, il construit aussi vos applications. 2 Go suffisent pour lancer des images déjà prêtes.',
  Recommended: 'Conseillé',
  '{n} ARM processor': '{n} processeur ARM',
  '{n} ARM processors': '{n} processeurs ARM',
  '{n} dedicated processor': '{n} processeur dédié',
  '{n} dedicated processors': '{n} processeurs dédiés',
  '{memory} GB of memory': '{memory} Go de mémoire',
  '{disk} GB disk': '{disk} Go de disque',
  'See all their servers': 'Voir tous leurs serveurs',
  'United States': 'États-Unis',
  Asia: 'Asie',
  'Prices in Europe, before tax, with the IPv4 address. Read on {date}.':
    'Prix en Europe, hors taxe, avec l’adresse IPv4. Relevés le {date}.',
  'Prices before tax, with the dedicated IPv4 address that your visitors need. Read on {date}; what counts is their page.':
    'Prix hors taxe, avec l’adresse IPv4 dédiée dont vos visiteurs ont besoin. Relevés le {date} ; c’est leur page qui fait foi.',
  'What you pay {host}': 'Ce que vous payez à {host}',
  'IPv4 address': 'Adresse IPv4',
  'Dedicated IPv4 address': 'Adresse IPv4 dédiée',
  Included: 'Comprise',
  'With tax': 'Avec la taxe',
  'Every month, before tax': 'Chaque mois, hors taxe',
  'A month at most, before tax': 'Par mois au plus, hors taxe',
  'Choose this on their page': 'À choisir sur leur page',
  'A dedicated IPv4 address: visitors cannot reach applications on the shared one':
    'Une adresse IPv4 dédiée : les visiteurs n’atteignent pas les applications sur l’adresse partagée',
  'The location you want': 'L’emplacement que vous voulez',
  'Ubuntu 24.04, without a control panel': 'Ubuntu 24.04, sans panneau de contrôle',
  'An IPv4 address: without one, visitors cannot reach your applications':
    'Une adresse IPv4 : sans elle, les visiteurs n’atteignent pas vos applications',
  'You pay on their site, from your own account, and cancel there too. Shipkeep adds nothing to the price.':
    'Vous payez sur leur site, depuis votre propre compte, et vous y résiliez aussi. Shipkeep n’ajoute rien au prix.',
  '{host} bills your own account by the hour, until the server is deleted. Shipkeep adds nothing to the price.':
    '{host} facture votre propre compte à l’heure, jusqu’à la suppression du serveur. Shipkeep n’ajoute rien au prix.',
  '{host} bills your own account by the hour, even switched off, until the server is deleted. Shipkeep adds nothing to the price.':
    '{host} facture votre propre compte à l’heure, même serveur éteint, jusqu’à sa suppression. Shipkeep n’ajoute rien au prix.',
  'Nothing is bought yet: once connected, you see today’s price and what is left, then you confirm.':
    'Rien n’est encore acheté : une fois relié, vous voyez le prix du jour et ce qui reste, puis vous confirmez.',
  'Back to the servers': 'Revenir aux serveurs',
  'It owns its servers, projects and members. To join one that exists, ask one of its administrators to add your account.':
    'Elle possède ses serveurs, ses projets et ses membres. Pour en rejoindre une qui existe, demandez à l’un de ses administrateurs d’ajouter votre compte.',
  CLI: 'CLI',
  'In service': 'En service',
  Deleted: 'Supprimées',
  'Nothing here. When a database or a volume is deleted, the backups that it leaves in your bucket show here until you delete them.':
    'Rien ici. Quand une base de données ou un volume est supprimé, les sauvegardes qu’il laisse dans votre bucket s’affichent ici jusqu’à ce que vous les supprimiez.',
  'This removes {email} from the organization and from every project and environment. An organization always keeps one owner.':
    'Ceci retire {email} de l’organisation, de chaque projet et de chaque environnement. Une organisation garde toujours un propriétaire.',
  'Sign in to create an organization.': 'Connectez-vous pour créer une organisation.',
  'Each environment has its own resources, variables and rights.':
    'Chaque environnement a ses propres ressources, variables et droits.',
  'One that you already have, or one that you create at a provider.':
    'Un serveur que vous avez déjà, ou que vous créez chez un hébergeur.',
  'Server ordered at Hetzner': 'Serveur commandé chez Hetzner',
  '{name} was not ordered': '{name} n’a pas été commandé',
  'Remove this server': 'Retirer ce serveur',
  'It was removed already.': 'Il a déjà été retiré.',
  'It runs the control plane, which its agent upgrades: it can be removed only once its agent no longer answers.':
    'Il fait tourner le plan de contrôle, que son agent met à jour : on ne peut le retirer qu’une fois que son agent ne répond plus.',
  'Choose another server': 'Choisir un autre serveur',
  'Open their page again': 'Rouvrir leur page',
  'Open a terminal on it.': 'Ouvrez un terminal dessus.',
  'The Terminal tab of the server opens one in your browser.':
    'L’onglet Terminal du serveur en ouvre un dans votre navigateur.',
  'Its address, its user and its password are in your client area.':
    'Son adresse, son utilisateur et son mot de passe sont dans votre espace client.',
  'Run these lines there.': 'Lancez-y ces lignes.',
  'At your provider, choose Ubuntu 24.04 and paste this script where it asks for a first-boot script. It may call it cloud-init or user data.':
    'Chez votre hébergeur, choisissez Ubuntu 24.04 et collez ce script là où il demande un script de premier démarrage. Il peut l’appeler cloud-init ou « user data ».',
  'First-boot script': 'Script de premier démarrage',
  'Copy the script': 'Copier le script',
  'Read what it runs': 'Lire ce qu’il lance',
  'Script copied.': 'Script copié.',
  'It appears here once your provider created it and it started.':
    'Il apparaît ici une fois créé par votre hébergeur et démarré.',
  'Where you read the code': 'Où lire le code',
  'On the server: sudo tail /var/log/cloud-init-output.log':
    'Sur le serveur : sudo tail /var/log/cloud-init-output.log',
  'Often in the console of your provider’s site too.':
    'Souvent aussi dans la console du site de votre hébergeur.',
  'Nothing is installed before you type it here.':
    'Rien n’est installé avant que vous le tapiez ici.',
  'Code of the server': 'Code du serveur',
  'Six letters, at the end of /var/log/cloud-init-output.log on the server. They prove that it is yours.':
    'Six lettres, à la fin de /var/log/cloud-init-output.log sur le serveur. Elles prouvent qu’il est à vous.',
  'It downloads the script and checks its fingerprint.':
    'Elle télécharge le script et vérifie son empreinte.',
  'The script examines the server, then waits for your confirmation here.':
    'Le script examine le serveur, puis attend votre accord ici.',
  'Nothing is installed before.': 'Rien n’est installé avant.',
  'What is installed then': 'Ce qui est installé ensuite',
  'Docker and Caddy, from their official repositories.':
    'Docker et Caddy, depuis leurs dépôts officiels.',
  'BuildKit, which builds your applications.': 'BuildKit, qui construit vos applications.',
  'The Shipkeep agent. The panel has no SSH access.':
    'L’agent Shipkeep. Le panneau n’a aucun accès SSH.',
  'Preparing the command…': 'Préparation de la commande…',
  'Waiting for the server': 'En attente du serveur',
  'It appears here as soon as the command runs.': 'Il apparaît ici dès que la commande tourne.',
  'The command was shown when it was made. It works until {time}, on a server where you still have it.':
    'La commande a été montrée à sa création. Elle sert jusqu’à {time}, si vous l’avez encore.',
  'Make another command': 'Créer une autre commande',
  'Check that it is yours.': 'Vérifiez que c’est bien le vôtre.',
  'Your code designates this one. The others will be refused.':
    'Votre code désigne celui-ci. Les autres seront refusés.',
  'Several servers answered this command, and only one is yours. The code in your terminal designates it, the others will be refused.':
    'Plusieurs serveurs ont répondu à cette commande, et un seul est le vôtre. Le code de votre terminal le désigne, les autres seront refusés.',
  'Request received from': 'Demande reçue de',
  'Name on the machine': 'Nom sur la machine',
  Power: 'Puissance',
  '{n} processor': '{n} processeur',
  '{n} processors': '{n} processeurs',
  '{processors}, {memory} of memory': '{processors}, {memory} de mémoire',
  '{free} free of {total}': '{free} libres sur {total}',
  'Code shown in your terminal': 'Code affiché dans votre terminal',
  'Six letters. It proves that this server is yours.':
    'Six lettres. Il prouve que ce serveur est le vôtre.',
  'Name in Shipkeep': 'Nom dans Shipkeep',
  'Lowercase letters, digits and hyphens. You can change it later.':
    'Minuscules, chiffres et tirets. Vous pourrez le changer plus tard.',
  'The one your visitors reach.': 'Celle que vos visiteurs atteignent.',
  'This server will receive your applications and their secrets.':
    'Ce serveur recevra vos applications et leurs secrets.',
  'Add this server': 'Ajouter ce serveur',
  'Adding…': 'Ajout…',
  Refuse: 'Refuser',
  'Refuse them all': 'Les refuser tous',
  'Type the six letters that your terminal shows.':
    'Tapez les six lettres que votre terminal affiche.',
  'This is not an IP address.': 'Ce n’est pas une adresse IP.',
  'Type your password.': 'Tapez votre mot de passe.',
  'Type the code your app shows.': 'Tapez le code que votre application affiche.',
  'Another server has this name.': 'Un autre serveur porte ce nom.',
  'Enter the public address visitors reach. If this server has none, leave the field empty.':
    'Indiquez l’adresse publique que les visiteurs atteignent. Si ce serveur n’en a pas, laissez le champ vide.',
  'No server shows this code. {n} attempt left.':
    'Aucun serveur n’affiche ce code. Il reste {n} essai.',
  'No server shows this code. {n} attempts left.':
    'Aucun serveur n’affiche ce code. Il reste {n} essais.',
  'Server accepted': 'Serveur confirmé',
  'Caddy, which serves your sites over HTTPS': 'Caddy, qui sert vos sites en HTTPS',
  'The tools that build your applications': 'Les outils qui construisent vos applications',
  'The agent connects': 'L’agent se connecte',
  'The installation stopped at Docker': 'L’installation s’est arrêtée à Docker',
  'The installation stopped at Caddy': 'L’installation s’est arrêtée à Caddy',
  'The installation stopped at the tools that build your applications':
    'L’installation s’est arrêtée aux outils qui construisent vos applications',
  'The installation stopped at the agent': 'L’installation s’est arrêtée à l’agent',
  'Its terminal says why. Once that is settled, run the same command again: it goes on from here, without another confirmation.':
    'Le terminal dit pourquoi. Une fois la cause réglée, relancez la même commande : elle reprend ici, sans nouvelle confirmation.',
  'You can close this page: the installation continues on the server.':
    'Vous pouvez fermer cette page, l’installation continue sur le serveur.',
  'This is not my server: refuse it': 'Ce n’est pas mon serveur : le refuser',
  'Agent connected': 'Agent connecté',
  'Checking that the internet reaches it': 'Vérification depuis internet',
  'Reached from the internet, on ports 80 and 443': 'Joignable depuis internet, ports 80 et 443',
  'Not checked from the internet': 'Pas de vérification depuis internet',
  'It has no public address. Its page takes one.':
    'Il n’a pas d’adresse publique. Sa page permet d’en donner une.',
  'Add another server': 'Ajouter un autre serveur',
  // A server ordered at Hetzner (ADR 0044).
  'A server costs money every month: only an owner of the organization orders one. Ask one of them, or add a server you already have.':
    'Un serveur coûte de l’argent chaque mois : seul un propriétaire de l’organisation peut en commander. Demandez à l’un d’eux, ou ajoutez un serveur que vous avez déjà.',
  'Shipkeep orders the server and installs it. You find it here, ready to deploy. The Hetzner account is yours, and Hetzner bills you.':
    'Shipkeep commande le serveur et l’installe. Vous le retrouvez ici, prêt à déployer. Le compte Hetzner est le vôtre, et c’est Hetzner qui vous facture.',
  'Create a project for Shipkeep alone, in the Hetzner console.':
    'Créez un projet réservé à Shipkeep, dans la console Hetzner.',
  'A key opens its project only: your other servers stay out of reach.':
    'Une clé n’ouvre que son projet : vos autres serveurs restent hors d’atteinte.',
  'In that project, open Security, then API tokens.':
    'Dans ce projet, ouvrez Security, puis API tokens.',
  'Create a token with the Read & Write permission.':
    'Créez un jeton avec la permission Read & Write.',
  'Paste it here.': 'Collez-le ici.',
  'Open the Hetzner console': 'Ouvrir la console Hetzner',
  'Hetzner key': 'Clé Hetzner',
  'Encrypted, and never shown again.': 'Chiffrée, et jamais réaffichée.',
  'It takes the place of the key that ends in {hint}.':
    'Elle remplace la clé qui se termine par {hint}.',
  'Paste the key that Hetzner shows once.': 'Collez la clé que Hetzner montre une seule fois.',
  'Connect Hetzner': 'Relier Hetzner',
  'Disconnect Hetzner': 'Délier Hetzner',
  'Trying the key…': 'Essai de la clé…',
  'Nothing is ordered at this step. You confirm each purchase, with its price.':
    'Rien n’est commandé à cette étape. Chaque achat vous sera demandé, avec son prix.',
  'Without a key, the servers you ordered stay at Hetzner, which goes on billing them.':
    'Sans clé, les serveurs commandés restent chez Hetzner, qui continue de les facturer.',
  'Reading what Hetzner sells now…': 'Lecture de ce que Hetzner vend en ce moment…',
  'Hetzner does not answer. Try again in a moment: nothing was ordered.':
    'Hetzner ne répond pas. Réessayez dans un instant : rien n’a été commandé.',
  'Change the key': 'Changer de clé',
  'Change the Hetzner key, which ends in {hint}':
    'Changer la clé Hetzner, qui se termine par {hint}',
  Place: 'Lieu',
  Singapore: 'Singapour',
  'a month': 'par mois',
  'Sold out': 'Épuisé',
  'See the other model': 'Voir l’autre modèle',
  'See the {n} other models': 'Voir les {n} autres modèles',
  'Your SSH key': 'Votre clé SSH',
  'Choose a key': 'Choisissez une clé',
  'Choose the key that opens the server to you.':
    'Choisissez la clé qui vous ouvre le serveur, ou aucune.',
  'To enter the server yourself. Shipkeep has no SSH access to it.':
    'Pour entrer sur le serveur vous-même. Shipkeep n’y a aucun accès SSH.',
  'Your Hetzner project has none. Add one there to enter the server yourself: Shipkeep has no SSH access to it.':
    'Votre projet Hetzner n’en a pas. Ajoutez-en une là-bas pour entrer sur le serveur vous-même : Shipkeep n’y a aucun accès SSH.',
  '{model} in {place}, Ubuntu 24.04': '{model} à {place}, Ubuntu 24.04',
  'Order at {price} a month': 'Commander à {price} par mois',
  'Ordering…': 'Commande…',
  'Choose a model': 'Choisissez un modèle',
  'Hetzner does not know this key. Create another one in its console, then connect it.':
    'Hetzner ne connaît pas cette clé. Créez-en une autre dans sa console, puis reliez-la.',
  'This key only reads. Create one with the Read & Write permission.':
    'Cette clé ne fait que lire. Créez-en une avec la permission Read & Write.',
  'Your Hetzner account cannot have more servers. Ask for a higher limit in its console.':
    'Votre compte Hetzner ne peut pas avoir plus de serveurs. Demandez une limite plus haute dans sa console.',
  'It has no {model} left in {place} for now.': 'Il n’a plus de {model} à {place} pour le moment.',
  'Your Hetzner project already has a server named {name}.':
    'Votre projet Hetzner a déjà un serveur nommé {name}.',
  'Hetzner cannot take the request now. Try again in a moment.':
    'Hetzner ne peut pas prendre la demande pour l’instant. Réessayez dans un moment.',
  'Hetzner refused the request without saying why.':
    'Hetzner a refusé la demande sans dire pourquoi.',
  'Its answer was lost, and no server came of it.':
    'Sa réponse s’est perdue, et aucun serveur n’en est né.',
  'The price went up while this page was open. Here is the new one.':
    'Le prix a augmenté pendant que cette page était ouverte. Voici le nouveau.',
  'Another order still waits for the answer of Hetzner. Try again in a moment.':
    'Une autre commande attend encore la réponse de Hetzner. Réessayez dans un moment.',
  'This panel cannot install a server by itself: it needs an address in HTTPS and a published version.':
    'Ce panneau ne peut pas installer un serveur tout seul : il lui faut une adresse en HTTPS et une version publiée.',
  '{model} in {place}, {price} a month': '{model} à {place}, {price} par mois',
  'Hetzner did not create the server': 'Hetzner n’a pas créé le serveur',
  '{reason} Nothing was ordered, nor billed.': '{reason} Rien n’a été commandé, ni facturé.',
  'Hetzner never answered this order': 'Hetzner n’a jamais répondu à cette commande',
  'Look in its console whether {name} is there, since it would be billed. The key that could tell is no longer connected here.':
    'Regardez dans sa console si {name} existe, car il serait facturé. La clé qui pourrait le dire n’est plus reliée ici.',
  'Waiting for the answer of Hetzner': 'En attente de la réponse de Hetzner',
  'It is slow to come. Shipkeep looks for the server, and never orders it twice.':
    'Elle tarde. Shipkeep cherche le serveur, et ne le commande jamais deux fois.',
  'Ordered at Hetzner': 'Commandé chez Hetzner',
  'Server created': 'Serveur créé',
  'It presents itself from this address': 'Il se présente depuis cette adresse',
  'It presented itself from this address': 'Il s’est présenté depuis cette adresse',
  'It is the one you ordered: no code to type.':
    'C’est bien celui de votre commande : aucun code à taper.',
  'It starts, then calls Shipkeep by itself. There is nothing to do.':
    'Il démarre, puis appelle Shipkeep tout seul. Il n’y a rien à faire.',
  'A server answered from another address. If it is yours, type the code it shows.':
    'Un serveur a répondu depuis une autre adresse. S’il est à vous, tapez le code qu’il affiche.',
  'Type its code': 'Taper son code',
  'Shipkeep is installed on it': 'Shipkeep s’y installe',
  'It did not present itself within the hour': 'Il ne s’est pas présenté en une heure',
  'Its installation did not finish within the hour':
    'Son installation ne s’est pas terminée en une heure',
  'It was refused before it was installed': 'Il a été refusé avant d’être installé',
  'It exists at Hetzner, which bills it.': 'Il existe chez Hetzner, qui le facture.',
  'It exists at Hetzner, which bills it. Its log says what happened:':
    'Il existe chez Hetzner, qui le facture. Son journal dit ce qui s’est passé :',
  'Its log says why:': 'Son journal dit pourquoi :',
  'Choose another model': 'Choisir un autre modèle',
  'Connect it by hand': 'Le relier à la main',
  'Delete it at Hetzner': 'Le supprimer chez Hetzner',
  'Only an owner of the organization can delete it at Hetzner.':
    'Seul un propriétaire de l’organisation peut le supprimer chez Hetzner.',
  'Delete {name} at Hetzner': 'Supprimer {name} chez Hetzner',
  'Delete the server': 'Supprimer le serveur',
  'Its disk is erased with everything on it, and Hetzner stops billing {price} a month.':
    'Son disque est effacé avec tout ce qu’il contient, et Hetzner cesse de facturer {price} par mois.',
  '{name} left Shipkeep': '{name} n’est plus dans Shipkeep',
  'It is still at Hetzner': 'Il est toujours chez Hetzner',
  'It goes on costing you {price} a month, until it is deleted there.':
    'Il continue de vous coûter {price} par mois, jusqu’à sa suppression là-bas.',
  '{name} is deleted': '{name} est supprimé',
  'Deleted at Hetzner': 'Supprimé chez Hetzner',
  'Its disk is erased, and it costs nothing any more.':
    'Son disque est effacé, et il ne coûte plus rien.',
  'Deleting {name}': 'Suppression de {name}',
  'Waiting for Hetzner to delete it': 'En attente de sa suppression par Hetzner',
  'Shipkeep asks again until it answers. You can close this page.':
    'Shipkeep redemande jusqu’à obtenir une réponse. Vous pouvez fermer cette page.',
  '{name} was not deleted': '{name} n’a pas été supprimé',
  '{name} may still be at Hetzner': '{name} est peut-être encore chez Hetzner',
  'Hetzner did not delete it': 'Hetzner ne l’a pas supprimé',
  'Nobody can tell whether Hetzner deleted it': 'Impossible de savoir si Hetzner l’a supprimé',
  'This server is protected against deletion at Hetzner. Remove the protection in its console, then try again.':
    'Ce serveur est protégé contre la suppression chez Hetzner. Retirez la protection dans sa console, puis réessayez.',
  'Hetzner is not connected any more. Connect it again, or delete the server in its console.':
    'Hetzner n’est plus relié. Reliez-le de nouveau, ou supprimez le serveur dans sa console.',
  'The key that is connected now does not show this server: it may be deleted already, or be in another project. Look in the console of Hetzner.':
    'La clé reliée aujourd’hui ne montre pas ce serveur : il est peut-être déjà supprimé, ou dans un autre projet. Regardez dans la console Hetzner.',
  'This server no longer carries the label that Shipkeep gave it, so it was left alone. Delete it in the console of Hetzner.':
    'Ce serveur ne porte plus l’étiquette que Shipkeep lui avait donnée : il n’a pas été touché. Supprimez-le dans la console Hetzner.',
  'Hetzner never answered. Look in its console whether the server is still there.':
    'Hetzner n’a jamais répondu. Regardez dans sa console si le serveur existe encore.',
  'It is connected to Shipkeep, with what runs on it. Remove it from the list of servers first.':
    'Il est relié à Shipkeep, avec ce qui tourne dessus. Retirez-le d’abord de la liste des serveurs.',
  'Created, and not connected yet': 'Créé, mais pas encore relié',
  'Ordered at Hetzner, not in the list': 'Commandés chez Hetzner, absents de la liste',
  Follow: 'Suivre',
  'Follow {name}': 'Suivre {name}',
  '{price} a month': '{price} par mois',
  'Remove and delete the server': 'Retirer et supprimer le serveur',
  'Delete it at Hetzner too': 'Le supprimer aussi chez Hetzner',
  'Its disk is erased, and its billing stops. Otherwise it stays at Hetzner, and goes on costing you {price} a month.':
    'Son disque est effacé, et la facturation s’arrête. Sinon, il reste chez Hetzner et continue de vous coûter {price} par mois.',
  'It stays at Hetzner, which goes on billing {price} a month. Only an owner of the organization can delete it there.':
    'Il reste chez Hetzner, qui continue de facturer {price} par mois. Seul un propriétaire de l’organisation peut le supprimer là-bas.',
  'Shipkeep could not read whether it was ordered at Hetzner, where it would go on costing.':
    'Shipkeep n’a pas pu lire s’il a été commandé chez Hetzner, où il continuerait de coûter.',
  'These volumes are erased with its disk. Copy what you need before you remove it:':
    'Ces volumes sont effacés avec son disque. Copiez ce dont vous avez besoin avant de le retirer :',
  'Its hour is over. Nothing was installed.': 'Son heure est passée. Rien n’a été installé.',
  'The hour to install {name} is over. What is already installed stays, and another command goes on from there.':
    'L’heure pour installer {name} est passée. Ce qui est déjà installé reste, et une autre commande reprend de là.',
  'You refused {name}. Its installation stops, and what is already installed stays.':
    'Vous avez refusé {name}. Son installation s’arrête, et ce qui est déjà installé reste.',
  'You refused what answered it. Nothing was installed.':
    'Vous avez refusé ce qui y a répondu. Rien n’a été installé.',
  'Five codes were wrong, so it no longer works. Nothing was installed.':
    'Cinq codes étaient faux, elle ne marche donc plus. Rien n’a été installé.',
  'The control plane does not answer. This page keeps asking.':
    'Le plan de contrôle ne répond pas. Cette page continue de demander.',
  'Run one command on the machine, then accept it here.':
    'Lancez une commande sur la machine, puis acceptez-la ici.',
  'No server yet. Add one to deploy your first application.':
    'Aucun serveur. Ajoutez-en un pour déployer votre première application.',
  // The map of an environment.
  'Nothing runs here yet.': 'Rien ne tourne encore ici.',
  'Applications and databases appear here on a map, with what links them, as soon as you add them.':
    'Les applications et les bases de données apparaîtront ici sur une carte, avec ce qui les relie, dès que vous en ajouterez.',
  View: 'Affichage',
  Map: 'Carte',
  Cards: 'Fiches',
  List: 'Liste',
  'Simulation: nothing is stopped': "Simulation : rien n'est arrêté",
  'Leave the simulation': 'Quitter la simulation',
  'What if a server fails?': 'Et si un serveur tombe ?',
  'This environment holds more than a map shows: only its first 200 applications and 200 databases, by name, are here.':
    "Cet environnement contient plus qu'une carte ne montre : seules ses 200 premières applications et ses 200 premières bases, par nom, sont ici.",
  If: 'Si',
  'fails,': 'tombe,',
  'The server that fails': 'Le serveur qui tombe',
  '{n} address out of {total} no longer answers': '{n} adresse sur {total} ne répond plus',
  '{n} addresses out of {total} no longer answer': '{n} adresses sur {total} ne répondent plus',
  'every address still answers': 'toutes les adresses répondent encore',
  'Working it out…': 'Calcul en cours…',
  'The map comes from the configurations and from what runs. What is outside Shipkeep is not on it.':
    "La carte vient des configurations et de ce qui tourne. Ce qui est hors de Shipkeep n'y figure pas.",
  'Only those who can deploy here can simulate it.':
    'Seules les personnes qui peuvent déployer ici peuvent faire cette simulation.',
  'Show what a server holds': 'Montrer ce que porte un serveur',
  '{n} service': '{n} service',
  '{n} services': '{n} services',
  'does not answer': 'ne répond pas',
  'measured requests': 'requêtes mesurées',
  'link stated in a configuration': 'lien écrit dans une configuration',
  'Tidy up': 'Ranger',
  'Map of the environment': "Carte de l'environnement",
  'Your visitors': 'Vos visiteurs',
  'and {n} more': 'et {n} de plus',
  'no longer answers': 'ne répond plus',
  online: 'en ligne',
  'not seen yet': 'pas encore vu',
  'No backup': 'Aucune sauvegarde',
  'Backed up just now': "Sauvegarde à l'instant",
  'Backed up {n} min ago': 'Sauvegarde il y a {n} min',
  'Backed up {n} h ago': 'Sauvegarde il y a {n} h',
  'Backed up {n} d ago': 'Sauvegarde il y a {n} j',
  'maintenance page': 'page de maintenance',
  'nothing deployed yet': 'rien de déployé encore',
  '{n} service online': '{n} service en ligne',
  '{n} services online': '{n} services en ligne',
  '{n} operation under way': '{n} opération en cours',
  '{n} operations under way': '{n} opérations en cours',
  '{n} is down': '{n} en panne',
  '{n} are down': '{n} en panne',
  'server unreachable': 'serveur injoignable',
  'No server it runs on answers.': 'Aucun serveur où elle tourne ne répond.',
  'deployment failed': 'échec du déploiement',
  'deployment cancelled': 'déploiement annulé',
  'What your visitors would see': 'Ce que verraient vos visiteurs',
  'No address leads to this environment.': 'Aucune adresse ne mène à cet environnement.',
  'What would be lost': 'Ce qui serait perdu',
  'No data: it holds none.': "Aucune donnée : il n'en porte pas.",
  'To start again, in this order': 'Pour repartir, dans cet ordre',
  'Nothing to do.': 'Rien à faire.',
  'This is a simulation: nothing is stopped. Shipkeep does not move services by itself yet.':
    "C'est une simulation : rien n'est arrêté. Shipkeep ne déplace pas encore les services tout seul.",
  'Set the backups': 'Régler les sauvegardes',
  'not affected': 'pas touchée',
  offline: 'hors ligne',
  weakened: 'diminuée',
  'stays online': 'reste en ligne',
  'everything: there is no backup': "tout : il n'y a aucune sauvegarde",
  'less than one minute of data': "moins d'une minute de données",
  'up to {n} min of data': "jusqu'à {n} min de données",
  'up to {n} h of data': "jusqu'à {n} h de données",
  'up to {n} d of data': "jusqu'à {n} j de données",
  'No backup: everything is lost': 'Aucune sauvegarde : tout est perdu',
  'Less than one minute of data lost': "Moins d'une minute de données perdue",
  'Up to {n} min of data lost': "Jusqu'à {n} min de données perdues",
  'Up to {n} h of data lost': "Jusqu'à {n} h de données perdues",
  'Up to {n} d of data lost': "Jusqu'à {n} j de données perdues",
  '{n} of {replicas} replicas left': 'Répliques restantes : {n} sur {replicas}',
  'Its volume {name} is on {server}': 'Son volume {name} est sur {server}',
  'Its database {name} is on {server}': 'Sa base {name} est sur {server}',
  'Its databases {names} are on {server}': 'Ses bases {names} sont sur {server}',
  'It runs only on {server}': 'Elle ne tourne que sur {server}',
  '{name} no longer answers': '{name} ne répond plus',
  'Its other replicas are enough': 'Ses autres répliques suffisent',
  'does not answer already': 'ne répond déjà pas',
  'answers, without {names}': 'répond, sans {names}',
  'Restore {names} on another server, from the last backup':
    'Restaurer {names} sur un autre serveur, depuis la dernière sauvegarde',
  'Restore {names} and {more} more on another server, from the last backup':
    'Restaurer {names} et {more} de plus sur un autre serveur, depuis la dernière sauvegarde',
  'Create {names} again, empty': 'Recréer {names}, vide',
  'Create {names} and {more} more again, empty': 'Recréer {names} et {more} de plus, vides',
  'Restore the files of {name} on another server, then deploy it':
    'Restaurer les fichiers de {name} sur un autre serveur, puis la déployer',
  'Deploy {name} on another server, without its files':
    'Déployer {name} sur un autre serveur, sans ses fichiers',
  'Deploy {names} again: there is room on {servers}':
    'Redéployer {names} : il y a la place sur {servers}',
  'Deploy {names} and {more} more again: there is room on {servers}':
    'Redéployer {names} et {more} de plus : il y a la place sur {servers}',
  'End the maintenance of {name}, then deploy it again':
    'Terminer la maintenance de {name}, puis redéployer',
  'Make room for {name}: no other server takes it now':
    'Faire de la place pour {name} : aucun autre serveur ne peut la prendre maintenant',
  'Check the DNS of {names}: it must no longer lead to {server}':
    'Vérifier le DNS de {names} : il ne doit plus mener à {server}',
  'Check the DNS of {names} and {more} more: it must no longer lead to {server}':
    'Vérifier le DNS de {names} et {more} de plus : il ne doit plus mener à {server}',
  'Backing up {name} is what would help most: without a backup it never comes back.':
    'Le plus utile serait de sauvegarder {name} : sans sauvegarde, ses données ne reviennent jamais.',
  'The last backup of {name} is old: backing it up every day would bring the loss down to one day at most.':
    'La dernière sauvegarde de {name} est ancienne : la sauvegarder tous les jours ramènerait la perte à un jour au plus.',
  'Backing up {name} every hour would bring the loss down to one hour at most.':
    'Sauvegarder {name} toutes les heures ramènerait la perte à une heure au plus.',
  'With a second replica on another server, {name} would go on answering.':
    'Avec une seconde réplique sur un autre serveur, {name} continuerait de répondre.',
  'None of its replicas runs.': 'Aucune de ses répliques ne tourne.',
  'Someone stopped it: nothing runs.': "Quelqu'un l'a arrêtée : rien ne tourne.",
  'Visitors see the maintenance page.': 'Les visiteurs voient la page de maintenance.',
  'Deploy it to see it here.': 'Déployez-la pour la voir ici.',
  'Its servers have not looked at it yet.': "Ses serveurs ne l'ont pas encore regardée.",
  'no request': 'aucune requête',
  '{n} req/min': '{n} req/min',
  '{n} req/s': '{n} req/s',
  'CPU over the last hour': 'Processeur sur la dernière heure',
  'no server': 'aucun serveur',
  'On {name}': 'Sur {name}',
  'On no server': 'Sur aucun serveur',
  Uses: 'Utilise',
  'Move left': 'Déplacer vers la gauche',
  'Move up': 'Déplacer vers le haut',
  'Move down': 'Déplacer vers le bas',
  'Move right': 'Déplacer vers la droite',
  'deployed {ago}': 'déployée {ago}',
  'Runs on': 'Tourne sur',
  '{n} replica': '{n} réplique',
  '{n} replicas': '{n} répliques',
  'Move the card': 'Déplacer la fiche',
  Move: 'Déplacer',
  Open: 'Ouvrir',
  Applications: 'Applications',
  '{n} degraded service': '{n} service dégradé',
  '{n} degraded services': '{n} services dégradés',
  '{n} service in maintenance': '{n} service en maintenance',
  '{n} services in maintenance': '{n} services en maintenance',
  '{n} stopped service': '{n} service arrêté',
  '{n} stopped services': '{n} services arrêtés',
  // The variables of an application (delivery/variables-panel.ts).
  'What the application receives when it starts. A change comes into service with the next deployment.':
    "Ce que l'application reçoit quand elle démarre. Un changement entre en service au déploiement suivant.",
  'Its shipkeep.yml is not on {branch} yet. Until it is, only the values of its secrets change here.':
    "Son shipkeep.yml n'est pas encore sur {branch}. D'ici là, seules les valeurs de ses secrets changent ici.",
  'Its variables are declared in its Compose file. Only the values of its secrets change here.':
    'Ses variables sont déclarées dans son fichier Compose. Seules les valeurs de ses secrets changent ici.',
  'Follow the deployment': 'Suivre le déploiement',
  'The secrets of the environment could not be listed: what they have is not known here.':
    "Les secrets de l'environnement n'ont pas pu être listés : leur état n'est pas connu ici.",
  'Name of the variable': 'Nom de la variable',
  'Value of {name}': 'Valeur de {name}',
  'Database that gives {name}': 'Base de données qui fournit {name}',
  'Choose a database.': 'Choisissez une base de données.',
  'No value yet': 'Pas encore de valeur',
  'A deployment is refused until it has one': "Un déploiement est refusé tant qu'elle n'en a pas",
  'Hidden value': 'Valeur masquée',
  'In service from the next deployment': 'En service au prochain déploiement',
  'Correct the fields in red first: nothing was sent.':
    "Corrigez d'abord les champs en rouge : rien n'a été envoyé.",
  'In service once the deployment under way succeeds':
    'En service dès que le déploiement en cours réussit',
  'Its address and its password follow the database':
    "L'adresse et le mot de passe suivent la base",
  'Its address and its password follow the database.':
    "L'adresse et le mot de passe suivent la base.",
  Empty: 'Vide',
  'Cancel the change of {name}': 'Annuler le changement de {name}',
  'Do not add {name}': 'Ne pas ajouter {name}',
  Undo: 'Annuler',
  'Give a value': 'Donner une valeur',
  'Give a value to {name}': 'Donner une valeur à {name}',
  'More for {name}': 'Plus pour {name}',
  'No variable yet: the application starts with none.':
    "Pas encore de variable : l'application démarre sans.",
  'Turn into a secret': 'En faire un secret',
  'Remove from {application}': 'Retirer de {application}',
  'Encrypted in Shipkeep': 'Chiffrée dans Shipkeep',
  'Given by the database': 'Fournie par la base',
  'Replace {name}': 'Remplacer {name}',
  Removed: 'Retirée',
  'New value': 'Nouvelle valeur',
  'Another database': 'Autre base',
  'Written in shipkeep.yml, where everybody who reads the file sees it.':
    'Écrite dans shipkeep.yml, où tous ceux qui lisent le fichier la voient.',
  'Its old value stays in the history of the repository: give it a new one.':
    "L'ancienne valeur reste dans l'historique du dépôt : donnez-en une nouvelle.",
  'Nobody can read it again here, only replace it.':
    'Personne ne pourra la relire ici, seulement la remplacer.',
  'The old one stays in service until the deployment.':
    "L'ancienne reste en service jusqu'au déploiement.",
  'The environment has this secret already: left empty, it keeps its value.':
    "L'environnement a déjà ce secret : laissé vide, il garde sa valeur.",
  'Its value stays encrypted in the environment, where it can be erased.':
    "Sa valeur reste chiffrée dans l'environnement, où vous pouvez l'effacer.",
  'The application no longer gets it from its next deployment.':
    "L'application ne la reçoit plus à partir de son prochain déploiement.",
  'Replaced {when} by {who}': 'Remplacée {when} par {who}',
  'Set {when} by {who}': 'Définie {when} par {who}',
  'Replaced {when}': 'Remplacée {when}',
  'Set {when}': 'Définie {when}',
  'This value is too long.': 'Cette valeur est trop longue.',
  'Type its new value, or cancel this change.':
    'Tapez la nouvelle valeur, ou annulez ce changement.',
  'Type its value.': 'Tapez sa valeur.',
  New: 'Nouvelle',
  'Replaces the current value': 'Remplace la valeur actuelle',
  'The same: nothing to change': 'Identique : rien à changer',
  'Given by the database {database} already': 'Déjà fournie par la base {database}',
  'Empty: nothing to take': 'Vide : rien à reprendre',
  '{n} variable read in your .env': '{n} variable lue dans votre .env',
  '{n} variables read in your .env': '{n} variables lues dans votre .env',
  'Read in this page. Nothing is sent yet.': "Lues dans cette page. Rien n'est encore envoyé.",
  'Paste another text': 'Coller un autre texte',
  'What {name} becomes': 'Ce que devient {name}',
  'Left as it is': 'Laissée',
  'Take {n} variable': 'Reprendre {n} variable',
  'Take {n} variables': 'Reprendre {n} variables',
  'The content of your .env. It is read in this page, and nothing is sent before you save.':
    "Le contenu de votre .env. Il est lu dans cette page, et rien n'est envoyé avant que vous enregistriez.",
  'No variable was found in this text. Write one NAME=value a line.':
    'Aucune variable trouvée dans ce texte. Écrivez un NOM=valeur par ligne.',
  'Read the variables': 'Lire les variables',
  '{n} change, not in service yet': '{n} changement, pas encore en service',
  '{n} changes, not in service yet': '{n} changements, pas encore en service',
  'See the lines': 'Voir les lignes',
  'Save only': 'Enregistrer seulement',
  'Save and deploy': 'Enregistrer et déployer',
  'Save and open a pull request': 'Enregistrer et ouvrir une pull request',
  'The values of the secrets are never in it': "Les valeurs des secrets n'y sont jamais",
  'The file says it already: there is nothing to write.':
    "Le fichier le dit déjà : il n'y a rien à écrire.",
  'Other applications to deploy': 'Autres applications à déployer',
  'Deploy {name} too': 'Déployer {name} aussi',
  'It uses {names}. Otherwise it keeps the old value until its next deployment.':
    "Elle utilise {names}. Sinon, elle garde l'ancienne valeur jusqu'à son prochain déploiement.",
  'Encrypt {names} in Shipkeep': 'Chiffrer {names} dans Shipkeep',
  'Add the name {names} to shipkeep.yml': 'Ajouter le nom {names} à shipkeep.yml',
  'Add the names {names} to shipkeep.yml': 'Ajouter les noms {names} à shipkeep.yml',
  'Write {names} in shipkeep.yml': 'Écrire {names} dans shipkeep.yml',
  'Remove {names} from shipkeep.yml': 'Retirer {names} de shipkeep.yml',
  ', by a commit on {branch}': ', par un commit sur {branch}',
  ', in a pull request into {branch}': ', dans une pull request vers {branch}',
  'Deploy {application} with these values': 'Déployer {application} avec ces valeurs',
  'Its push deploys {application} with these values':
    'Son push déploie {application} avec ces valeurs',
  'Merging it on GitHub deploys {application} with these values':
    'La fusionner sur GitHub déploie {application} avec ces valeurs',
  'Merge it on GitHub, then press Deploy': 'La fusionner sur GitHub, puis appuyer sur Déployer',
  'Checking the changes…': 'Vérification des changements…',
  'Encrypting the values…': 'Chiffrement des valeurs…',
  'Writing shipkeep.yml…': 'Écriture de shipkeep.yml…',
  'Committed. Waiting for GitHub to announce it…':
    "Commit fait. En attente de l'annonce de GitHub…",
  'Asking for the deployment…': 'Demande du déploiement…',
  '{n} other': '{n} autre',
  '{n} others': '{n} autres',
  'Changed in shipkeep.yml since you opened this page: {names}. Look at them again, then save.':
    'Changé dans shipkeep.yml depuis que vous avez ouvert cette page : {names}. Vérifiez, puis enregistrez.',
  'The file in the repository is not a valid configuration. Correct it first, under shipkeep.yml.':
    "Le fichier du dépôt n'est pas une configuration valide. Corrigez-le d'abord, sous shipkeep.yml.",
  'The configuration changed at the same moment. Save again: your changes are made on the latest version.':
    'La configuration a changé au même moment. Enregistrez de nouveau : vos changements se font sur la dernière version.',
  'Pull request #{number} opened. Merge it into {branch}, then press Deploy.':
    'Pull request #{number} ouverte. Fusionnez-la dans {branch}, puis appuyez sur Déployer.',
  'Pull request #{number} opened. Merging it into {branch} deploys the change.':
    'Pull request #{number} ouverte. La fusionner dans {branch} déploie le changement.',
  'Committed to {branch}. Its push deploys the change.':
    'Commit fait sur {branch}. Son push déploie le changement.',
  'Committed to {branch}. Press Deploy when you are ready to apply it.':
    "Commit fait sur {branch}. Appuyez sur Déployer quand vous êtes prêt à l'appliquer.",
  'Saved. Press Deploy when you are ready to apply it.':
    "Enregistré. Appuyez sur Déployer quand vous êtes prêt à l'appliquer.",
  'Committed to {branch}, and GitHub has not announced it to Shipkeep yet. Press Deploy once it has.':
    "Commit fait sur {branch}, et GitHub ne l'a pas encore annoncé à Shipkeep. Appuyez sur Déployer ensuite.",
  'Saved. The deployment has started.': 'Enregistré. Le déploiement a commencé.',
  'Saved, and not deployed.': 'Enregistré, mais pas déployé.',
  'Where do these values go, and who can read them?': 'Où vont ces valeurs, et qui peut les lire ?',
  'the one that runs it': "celui qui l'exécute",
  'In Shipkeep, nobody can read a secret again, not even an owner. Two others can: the administrator (root) of the server of Shipkeep or of {server}, and whoever may open a terminal in {application}.':
    "Dans Shipkeep, personne ne peut relire un secret, même un propriétaire. Deux autres le peuvent : l'administrateur (root) du serveur de Shipkeep ou de {server}, et ceux qui ont le droit d'ouvrir un terminal dans {application}.",
  'Your browser': 'Votre navigateur',
  'Sends the value over HTTPS. It never comes back here.':
    'Envoie la valeur en HTTPS. Elle ne revient jamais ici.',
  'Keeps it encrypted in its database. The key is a separate file.':
    'La garde chiffrée dans sa base. La clé est un fichier à part.',
  'The server that runs it': "Le serveur qui l'exécute",
  'Gets it over an encrypted connection, when the application is deployed.':
    'La reçoit par une connexion chiffrée, au déploiement.',
  'Container of {application}': 'Conteneur de {application}',
  'Reads it as an environment variable. Its logs hide it, from 8 characters.':
    "La lit comme une variable d'environnement. Ses logs la masquent, à partir de 8 caractères.",
};

/** The texts that name the usual port which answers in place of `run.port`, one set for each. */
function answersOnAnotherPort(): Record<string, string> {
  const texts: Record<string, string> = {};
  for (const port of ['80', '3000', '4000', '4321', '5000', '8000', '8080', '8888']) {
    texts[`nothing answers on its port, ${port} does`] =
      `rien ne répond sur son port, le ${port} répond`;
    texts[`nothing answers on the port the health check reaches; port ${port} does`] =
      `rien ne répond sur le port que le contrôle de santé atteint ; le port ${port} répond`;
    texts[
      `A replica did not become healthy: nothing answers on run.port, but its container answers on port ${port}. If that is the application, set run.port to ${port} in shipkeep.yml, then deploy again.`
    ] =
      `Une réplique n'est pas devenue saine : rien ne répond sur run.port, mais son conteneur répond sur le port ${port}. Si c'est l'application, mettez ${port} dans run.port de shipkeep.yml, puis déployez à nouveau.`;
  }
  return texts;
}
