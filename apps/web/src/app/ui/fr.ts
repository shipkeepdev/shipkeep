// French texts of the interface, keyed by the English source text. English is the source language
// (CLAUDE.md); the French copy comes from the design. A text without an entry shows in English.
export const FR: Readonly<Record<string, string>> = {
  '{engine} keeps its data in memory: {size} of this is for it. Once that is full, it refuses writes and still reads.':
    '{engine} garde ses données en mémoire : {size} de celle-ci leur sont réservés. Une fois cette part pleine, les écritures sont refusées et les lectures continuent.',
  '{free} left of {total}': '{free} libres sur {total}',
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
  '/ 8 active': '/ 8 actives',
  '0.4 s': '0,4 s',
  '0.6 GiB': '0,6 Gio',
  '0.8 s': '0,8 s',
  '09 Projects': '09 Projets',
  '1 CPU (default)': '1 CPU (par défaut)',
  '1 CPU · 1 GiB': '1 CPU · 1 Gio',
  '1 CPU · 1 GiB · 4 previews max': '1 CPU · 1 Gio · 4 previews max',
  '1 GiB · stops at 1.2 GiB': '1 Gio · arrêt à 1,2 Gio',
  '1 alert': '1 alerte',
  '1 core': '1 cœur',
  '1 failing': '1 en échec',
  '1 h ago': 'il y a 1 h',
  '1 min ago': 'il y a 1 min',
  '1 month ago': 'il y a 1 mois',
  '1 s ago': 'il y a 1 s',
  '1 server': '1 serveur',
  '1. Save the token in /etc/shipkeep/join-token, readable by root only.':
    '1. Enregistrez le jeton dans /etc/shipkeep/join-token, lisible par root seulement.',
  '1. Save the token to /etc/shipkeep/join-token, readable by root only.':
    '1. Enregistrez le jeton dans /etc/shipkeep/join-token, lisible par root seulement.',
  '1.1 GiB': '1,1 Gio',
  '1.8 GiB': '1,8 Gio',
  '10 Project': '10 Projet',
  '11 Environment': '11 Environnement',
  '11 apps · 3 system': '11 apps · 3 système',
  '11 d': '11 j',
  '11 resources': '11 ressources',
  '12 Server': '12 Serveur',
  '12 min ago': 'il y a 12 min',
  '13 Database': '13 Base de données',
  '14 allowed repositories': '14 dépôts autorisés',
  '14 daily · 8 weekly': '14 quotidiennes · 8 hebdomadaires',
  '14 days': '14 jours',
  '15 Deployment': '15 Déploiement',
  '16 GiB': '16 Gio',
  '16 Integrations': '16 Intégrations',
  '17 Shared variables': '17 Variables partagées',
  '17 d': '17 j',
  '18 GiB': '18 Gio',
  '18 s ago': 'il y a 18 s',
  '19 d': '19 j',
  '198 MB': '198 Mo',
  '2 cores': '2 cœurs',
  '2 databases': '2 bases',
  '2 h ago': 'il y a 2 h',
  '2 members': '2 membres',
  '2 min ago': 'il y a 2 min',
  '2 months ago': 'il y a 2 mois',
  '2 s ago': 'il y a 2 s',
  '2 servers': '2 serveurs',
  '2. Write /etc/shipkeep/agent.yaml.': '2. Écrivez /etc/shipkeep/agent.yaml.',
  '2.0 GiB': '2,0 Gio',
  '2.1 GiB': '2,1 Gio',
  '20 Organization': '20 Organisation',
  '21 Settings': '21 Réglages',
  '210 MiB': '210 Mio',
  '212 GiB': '212 Gio',
  '212 MB': '212 Mo',
  '213 MB': '213 Mo',
  '214 MB': '214 Mo',
  '22 Profile': '22 Profil',
  '221 MB': '221 Mo',
  '23 Vulnerabilities': '23 Vulnérabilités',
  '24 First start': '24 Premier démarrage',
  '24 d': '24 j',
  '28 d': '28 j',
  '2FA enabled': '2FA activée',
  '2FA off': '2FA désactivée',
  '2FA required for everyone': '2FA obligatoire pour tous',
  '3 active': '3 actives',
  '3 d ago': 'il y a 3 j',
  '3 days': '3 jours',
  '3 environments': '3 environnements',
  '3 members': '3 membres',
  '3 replicas · 3 servers': '3 répliques · 3 serveurs',
  '3 replicas · spread across 3 servers': '3 répliques · réparties sur 3 serveurs',
  '3 resources': '3 ressources',
  '3 s ago': 'il y a 3 s',
  '3 servers': '3 serveurs',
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
  'Choose where images come from': "Choisir d'où viennent les images",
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
  'From a shipkeep.yml with an image, in an environment of a project.':
    "Depuis un shipkeep.yml avec une image, dans un environnement d'un projet.",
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
  'Managed database': 'Base gérée',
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
  'Every backup': 'Toutes les sauvegardes',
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
  'No database yet': 'Aucune base pour le moment',
  '{n} late': '{n} en retard',
  '{n} to schedule': '{n} à planifier',
  '{n} to come': '{n} à venir',
  'The apps could not be read': "Les applications n'ont pas pu être lues",
  'Their alerts are unknown. Reload the page to try again.':
    'Leurs alertes sont inconnues. Rechargez la page pour réessayer.',
  'the last one {age}': 'la dernière {age}',
  '{name}: backup late': '{name} : sauvegarde en retard',
  '{place} · the last one {age}': '{place} · la dernière {age}',
  '{place} · not backed up': '{place} · non sauvegardée',
  'Other databases with a late backup: {n}': 'Autres bases avec une sauvegarde en retard : {n}',
  'The Databases page shows the age of each': "La page Bases de données donne l'âge de chacune",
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
  'Preview database': 'Base de données',
  'Public images need nothing. Store a private registry once; Git sources come later.':
    'Les images publiques ne demandent rien. Enregistrez un registre privé une fois ; les sources Git arrivent plus tard.',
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
  '3.4 GiB': '3,4 Gio',
  '3/3 healthy': '3/3 saines',
  '30 d': '30 j',
  '30 days': '30 jours',
  '310 MB': '310 Mo',
  '32 GiB': '32 Gio',
  '32 letters and digits': '32 lettres et chiffres',
  '35 live · 2 failed · 1 cancelled': '35 en ligne · 2 échecs · 1 annulé',
  '38 MiB': '38 Mio',
  '388 templates · 24 shown': '388 modèles · 24 affichés',
  '4 GiB': '4 Gio',
  '4 h ago': 'il y a 4 h',
  '4 members': '4 membres',
  '4 min ago': 'il y a 4 min',
  '4 projects · 11 environments · 6 servers in 3 regions':
    '4 projets · 11 environnements · 6 serveurs sur 3 régions',
  '4 resources': '4 ressources',
  '4.2 GiB': '4,2 Gio',
  '40 min ago': 'il y a 40 min',
  '401 MB': '401 Mo',
  '407 MB': '407 Mo',
  '409 MB': '409 Mo',
  '41 s ago': 'il y a 41 s',
  '412 MB': '412 Mo',
  '420 MiB': '420 Mio',
  '438 MB': '438 Mo',
  '480 MiB': '480 Mio',
  '4f2c1a9 · Adds PDF export': "4f2c1a9 · Ajoute l'export PDF",
  '4f2c1a9 · schema ok': '4f2c1a9 · schéma ok',
  '5 members': '5 membres',
  '5 resources': '5 ressources',
  '512Mi (default)': '512Mi (par défaut)',
  '1Gi (default)': '1Gi (par défaut)',
  '52 MB': '52 Mo',
  '52 s ago': 'il y a 52 s',
  '5xx errors': 'Erreurs 5xx',
  '5xx rate > 2%': 'Taux 5xx > 2 %',
  '6 agents connected · mTLS': '6 agents connectés · mTLS',
  '6 d': '6 j',
  '6 d ago': 'il y a 6 j',
  '6 resources': '6 ressources',
  '6-digit TOTP code': 'Code TOTP à 6 chiffres',
  '612 MiB': '612 Mio',
  '631 MB': '631 Mo',
  '64 MiB': '64 Mio',
  '7 d': '7 j',
  '7 resources': '7 ressources',
  '8 GiB': '8 Gio',
  '8 h ago': 'il y a 8 h',
  '8 of 10 left': '8 sur 10 restants',
  '88 MB': '88 Mo',
  '9 d ago': 'il y a 9 j',
  '9 resources': '9 ressources',
  '9 stateless · 2 with volume': '9 sans état · 2 avec volume',
  '9.8 GiB': '9,8 Gio',
  '96 MB': '96 Mo',
  '96 MiB': '96 Mio',
  'A connected provider lets you create a server from Shipkeep: the machine boots with the agent and its join token.':
    "Un fournisseur connecté permet de créer un serveur depuis Shipkeep : la machine démarre avec l'agent et son jeton d'adhésion.",
  'A multi-container app. Each service becomes a tracked resource.':
    'Une app multi-conteneurs. Chaque service devient une ressource suivie.',
  'A new database': 'Une nouvelle base',
  'A new database {name}-restore is created alongside. Nothing is overwritten.':
    "Une nouvelle base {name}-restore est créée à côté. Rien n'est écrasé.",
  'A new replica only receives traffic after it answers here.':
    "Une nouvelle réplique ne reçoit du trafic qu'après avoir répondu ici.",
  'A pasted Dockerfile or one in the repository, built with rootless BuildKit.':
    'Un Dockerfile collé ou dans le dépôt, construit en BuildKit rootless.',
  'A project groups the environments of a client or a product. Each environment has its own resources, variables and permissions.':
    "Un projet regroupe les environnements d'un client ou d'un produit. Chaque environnement a ses ressources, ses variables et ses droits.",
  'A project groups the environments of a client or a product. Each environment has its own resources, variables and rights.':
    "Un projet regroupe les environnements d'un client ou d'un produit. Chaque environnement a ses ressources, ses variables et ses droits.",
  'A repository-scoped key generated by Shipkeep. Fixed branch.':
    'Une clé limitée au dépôt, générée par Shipkeep. Branche fixe.',
  "A role set here replaces the person's project role here.":
    'Un rôle défini ici remplace ici le rôle de la personne sur le projet.',
  'A setup was previously started. Starting again replaces that setup key.':
    'Une configuration a déjà été commencée. La recommencer remplace sa clé de configuration.',
  'A single file, on a volume.': 'Un fichier, sur un volume.',
  'A token is shown only once. Every use is recorded in the audit log.':
    "Un jeton n'est affiché qu'une fois. Chaque usage est inscrit au journal d'audit.",
  'A whole instance or a project: apps, databases, variables and domains.':
    'Une instance entière ou un projet : apps, bases, variables et domaines.',
  'API token': "jeton d'API",
  'API token details and confirmation': "Détails du jeton d'API et confirmation",
  'API token list': "Liste des jetons d'API",
  'API tokens': 'Jetons API',
  'API tokens could not be loaded. Try again before making changes.':
    "Les jetons d'API n'ont pas pu être chargés. Réessayez avant toute modification.",
  'API tokens of this project': "Jetons d'API de ce projet",
  'API tokens, expiry and current access': "Jetons d'API, expiration et accès actuel",
  'Accepts builds': 'Accepte les builds',
  'Accepts new instances': 'Accepte de nouvelles instances',
  Access: 'Accès',
  Account: 'Compte',
  'Accounting export': 'Export compta',
  Action: 'Action',
  Active: 'Actif',
  Actor: 'Acteur',
  'Actor ID': "ID de l'acteur",
  Add: 'Ajouter',
  'Add a code from your authenticator to protect sign-in.':
    "Ajoutez un code de votre application d'authentification pour protéger la connexion.",
  'Add a domain': 'Ajouter un domaine',
  'Add a member': 'Ajouter un membre',
  'Add a registry': 'Ajouter un registre',
  'Add a script': 'Ajouter un script',
  'Add a server': 'Ajouter un serveur',
  'Add a source': 'Ajouter une source',
  'Add a task': 'Ajouter une tâche',
  'Add a variable': 'Ajouter une variable',
  'Add a volume': 'Ajouter un volume',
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
  'Adds PDF export': "Ajoute l'export PDF",
  Advanced: 'Avancé',
  'Affected resources': 'Ressources concernées',
  'Agent actions': "Actions de l'agent",
  'Agent log': "Journal de l'agent",
  'Agent memory': "Mémoire de l'agent",
  'Agent port': "Port de l'agent",
  Agents: 'Agents',
  'Alert rules': "Règles d'alerte",
  All: 'Tout',
  'All 3 containers are stopped.': 'Les 3 conteneurs sont arrêtés.',
  'All environments': 'Tous les environnements',
  'All projects': 'Tous les projets',
  'All your other sessions will be signed out.': 'Toutes vos autres sessions seront fermées.',
  'Allow a script or tool to act with the permissions you choose, never more than your own. Keep tokens private. You can have up to 50 active tokens.':
    "Permettez à un script ou à un outil d'agir avec les droits que vous choisissez, jamais plus que les vôtres. Gardez vos jetons privés. Vous pouvez avoir jusqu'à 50 jetons actifs.",
  'Allow self-approval': "Autoriser l'auto-approbation",
  'Already have a code?': 'Vous avez déjà un code ?',
  'Already registered?': 'Déjà inscrit ?',
  'An already built image, from any registry.':
    "Une image déjà construite, depuis n'importe quel registre.",
  'An in-place restore requires typing the database name and admin approval (ADR 0013). By default, it restores into a new database.':
    "Une restauration en place demande de taper le nom de la base et l'accord d'un admin (ADR 0013). Par défaut, elle se fait dans une nouvelle base.",
  'Anonymized clone of production': 'Clone anonymisé de production',
  'Another admin becomes the owner.': 'Un autre admin devient propriétaire.',
  'Any public repository. Built from source, no credentials.':
    "N'importe quel dépôt public. Construit depuis la source, sans identifiants.",
  Appearance: 'Apparence',
  Application: 'Application',
  'Application identity and build. Fields marked shipkeep.yml are driven by the repository.':
    "Identité et build de l'application. Les champs marqués shipkeep.yml sont pilotés par le dépôt.",
  'Application name': "Nom de l'application",
  'Application sections': "Sections de l'application",
  'Apply filters': 'Appliquer',
  'Appointment booking.': 'Prise de rendez-vous.',
  Approvals: 'Approbations',
  Approvers: 'Approbateurs',
  'Apps live': 'Applications en ligne',
  'At most': 'Au plus',
  'Atelier Nord · servers': 'Atelier Nord · serveurs',
  'Atelier Nord · you are the owner': 'Atelier Nord · vous en êtes propriétaire',
  'Audit events': "Événements d'audit",
  'Audit log': "Journal d'audit",
  'Authentication code': "Code d'authentification",
  'Authentication or recovery code': "Code d'authentification ou de récupération",
  'Authenticator code': "Code d'authentification",
  'Authenticator setup key': "Clé de configuration de l'application",
  'Auto deploy': 'Déploiement automatique',
  'Auto rollback on failure': 'Retour arrière auto si échec',
  'Auto update': 'Mise à jour automatique',
  "Automatic HTTPS via Let's Encrypt once the domain points at the server.":
    "HTTPS automatique via Let's Encrypt dès que le domaine pointe vers le serveur.",
  "Automatic HTTPS via Let's Encrypt. Caddy routes to healthy instances only.":
    "HTTPS automatique via Let's Encrypt. Caddy route vers les instances saines uniquement.",
  'Automatic cleanup': 'Nettoyage automatique',
  'Automatic security updates': 'Mises à jour de sécurité auto',
  Autoscaling: "Mise à l'échelle auto",
  Available: 'Disponible',
  'Average of the 3 replicas · threshold 85%': 'Moyenne des 3 répliques · seuil 85 %',
  Averages: 'Moyennes',
  'Axiom, New Relic, Loki or HTTP': 'Axiom, New Relic, Loki ou HTTP',
  'BI and shared queries.': 'BI et requêtes partagées.',
  'Back office on top of your SQL database.': 'Back-office sur votre base SQL.',
  'Back to TOTP code': 'Retour au code TOTP',
  'Back to sign in': 'Retour à la connexion',
  'Back up': 'Sauvegarder',
  'Backend for web and mobile apps.': 'Backend pour apps web et mobiles.',
  'Backend in a single binary.': 'Backend en un binaire.',
  Backup: 'Sauvegarde',
  'Backup before upgrade': 'Sauvegarde avant mise à jour',
  'Backup failed': 'Sauvegarde en échec',
  'Backup from': 'Sauvegarde du',
  Backups: 'Sauvegardes',
  'Backups of': 'Sauvegardes de',
  'Backups to your S3, confirmed restore': 'Sauvegardes vers votre S3, restauration confirmée',
  'Base directory': 'Dossier de base',
  'Based on p95': 'Selon le p95',
  'Before (your local time)': 'Avant (heure locale)',
  'Billing and customer site.': 'Facturation et site client.',
  Black: 'Noir',
  'Block above': 'Bloquer au-dessus de',
  'Blog and newsletter.': 'Blog et newsletter.',
  'Bot token': 'Jeton du bot',
  Branch: 'Branche',
  Breadcrumb: "Fil d'Ariane",
  Build: 'Build',
  'Build context': 'Contexte de build',
  'BuildImage → srv-ams-6 · rootless BuildKit': 'BuildImage → srv-ams-6 · BuildKit rootless',
  'Builds run on srv-ams-6': 'Les builds vont sur srv-ams-6',
  'CA fingerprint': 'Empreinte CA',
  CPU: 'CPU',
  'CPU · 3 replicas': 'CPU · 3 répliques',
  'Caddy 2.9 · live': 'Caddy 2.9 · en ligne',
  'Caddy is driven by the agent over a Unix socket. Routes only point to healthy instances.':
    "Caddy est piloté par l'agent via un socket Unix. Les routes ne pointent que vers des instances saines.",
  Cancel: 'Annuler',
  'Cancel deployment': 'Annuler le déploiement',
  Capacity: 'Capacité',
  'Cart redesign': 'Refonte du panier',
  Certificate: 'Certificat',
  'Certificate expires in < 14 d': 'Certificat expire < 14 j',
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
  Channel: 'Canal',
  Channels: 'Canaux',
  'Check session again': 'Vérifier à nouveau',
  'Check status again': 'Vérifier à nouveau',
  'Check the marked fields before continuing.': 'Vérifiez les champs signalés avant de continuer.',
  'Check your information and try again.': 'Vérifiez vos informations et réessayez.',
  'Checking two-factor authentication…': 'Vérification de la double authentification…',
  'Checking your session…': 'Vérification de votre session…',
  Choose: 'Choisir',
  'Choose a backup. Restoring to a new database is safe; restoring in place requires confirmation.':
    'Choisissez une sauvegarde. Une restauration vers une nouvelle base est sans risque ; une restauration en place demande une confirmation.',
  'Choose a name that identifies the tool using this token.':
    "Choisissez un nom qui identifie l'outil qui utilise ce jeton.",
  'Choose a repository': 'Choisir un dépôt',
  'Choose at least one permission for this token.':
    'Choisissez au moins une permission pour ce jeton.',
  'Choose one of the available lifetimes.': "Choisissez l'une des durées proposées.",
  Clear: 'Effacer',
  'Client Lumen · deploy': 'Client Lumen · déployer',
  'Client Lumen · protected · 7 resources on 3 servers':
    'Client Lumen · protégé · 7 ressources sur 3 serveurs',
  'Client Lumen · roles per environment': 'Client Lumen · rôles par environnement',
  'Client Verdi: read → developer': 'Client Verdi : lecture → développeur',
  Clone: 'Cloner',
  Close: 'Fermer',
  'Close menu': 'Fermer le menu',
  'Cloud providers': 'Fournisseurs cloud',
  'Cloudflare Tunnel': 'Tunnel Cloudflare',
  'Code expires in 14:52': 'Le code expire dans 14:52',
  'Code received': 'Code reçu',
  'Code sent to alex@atelier-nord.example. It expires in 15 minutes.':
    'Code envoyé à alex@atelier-nord.example. Il expire dans 15 minutes.',
  'Code sent to {email} if it has an account. It expires in 30 minutes.':
    'Code envoyé à {email} si un compte existe. Il expire dans 30 minutes.',
  'Code type': 'Type de code',
  'Columnar, real-time analytics.': 'Colonnes, analytique en temps réel.',
  Command: 'Commande',
  'Command to run on the server': 'Commande à lancer sur le serveur',
  'Commands run in an app container on a cron schedule.':
    "Commandes lancées dans un conteneur de l'app selon un horaire cron.",
  'Commit directly': 'Commiter directement',
  'Compose template': 'Modèle Compose',
  'Compose template “Grafana” imported from Coolify · 3 containers · Internal tools · production · srv-ams-3':
    'Modèle Compose « Grafana » importé de Coolify · 3 conteneurs · Outils internes · production · srv-ams-3',
  Configuration: 'Configuration',
  'Configuration changes': 'Changements de configuration',
  'Configuration lives in the repository. The interface rewrites it as a commit or pull request, never silently.':
    "La configuration vit dans le dépôt. L'interface la réécrit en commit ou en pull request, jamais en silence.",
  'Configuration saved. Deploy when you are ready to apply it.':
    "Configuration enregistrée. Déployez quand vous voulez l'appliquer.",
  'Configuration version': 'Version de la configuration',
  Configure: 'Configurer',
  'Confirm this security change': 'Confirmer ce changement de sécurité',
  'Confirm your authenticator': "Confirmez votre application d'authentification",
  Connect: 'Connecter',
  'Connect a source': 'Connecter une source',
  'Connection lost. You can retry this request.': 'Connexion perdue. Vous pouvez réessayer.',
  Container: 'Conteneur',
  'Container image': 'Image de conteneur',
  Containers: 'Conteneurs',
  'Containers, volumes and domains. Backups are kept for 30 days.':
    'Conteneurs, volumes et domaines. Les sauvegardes restent 30 jours.',
  Continue: 'Continuer',
  'Continue to sign in': 'Continuer vers la connexion',
  'Control plane': 'Plan de contrôle',
  'Control plane URL': 'URL du plan de contrôle',
  'Control plane backup': 'Sauvegarde du plan de contrôle',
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
  'Create a token': 'Créer un jeton',
  'Create account': 'Créer le compte',
  'Create an API token': "Créer un jeton d'API",
  'Create an account': 'Créer un compte',
  'Create an organization': 'Créer une organisation',
  'Create application': "Créer l'application",
  'Create environment': "Créer l'environnement",
  'Create environments': 'Créer des environnements',
  'Create organization': "Créer l'organisation",
  'Create project': 'Créer le projet',
  'Create projects': 'Créer des projets',
  'Create {name}-restore': 'Créer {name}-restore',
  'Create the database': 'Créer la base',
  Created: 'Créée',
  'created at the next deployment': 'créé au prochain déploiement',
  'Created by': 'Créé par',
  'Created {date}': 'Créé le {date}',
  creating: 'création',
  'Creating an organization makes you its owner, so it needs your password.':
    'Créer une organisation vous en rend propriétaire : votre mot de passe est demandé.',
  'Creating…': 'Création…',
  Critical: 'Critiques',
  'Current password': 'Mot de passe actuel',
  detached: 'détaché',
  'Disk (GiB)': 'Disque (Gio)',
  DNS: 'DNS',
  'Daily 02:00 · 30 d retention': 'Quotidienne 02:00 · rétention 30 j',
  'Danger zone': 'Zone de danger',
  'Dashboards and alerts.': 'Tableaux de bord et alertes.',
  'Dashboards export': 'Export dashboards',
  Data: 'Données',
  Database: 'Base',
  Databases: 'Bases de données',
  'Databases stay in place, unless the environment requests a restore from backup.':
    "Les bases restent en place, sauf si l'environnement demande une restauration depuis sauvegarde.",
  Date: 'Date',
  'Default TTL 3 d': 'TTL par défaut 3 j',
  'Defined once, referenced everywhere with {{ organization.NAME }}, {{ project.NAME }}, {{ environment.NAME }} or {{ server.NAME }}.':
    'Définies une fois, référencées partout avec {{ organisation.NOM }}, {{ projet.NOM }}, {{ environnement.NOM }} ou {{ serveur.NOM }}.',
  Delete: 'Supprimer',
  'Delete database': 'Supprimer la base',
  'Delete organization': "Supprimer l'organisation",
  'Delete orphaned volumes': 'Supprimer les volumes orphelins',
  'Delete service': 'Supprimer le service',
  'Delete the application': "Supprimer l'application",
  'Delete the organization': "Supprimer l'organisation",
  'Delete {name}': 'Supprimer {name}',
  'Deletes linked projects, resources and servers.':
    'Supprime projets, ressources et serveurs liés.',
  'Deletes projects, resources and linked servers.':
    'Supprime projets, ressources et serveurs liés.',
  'Deletes the container and the volume. Backups are kept for 30 days.':
    'Supprime le conteneur et le volume. Les sauvegardes restent 30 jours.',
  'Deleting…': 'Suppression…',
  Deploy: 'Déployer',
  'Deploy an application': 'Déployer une application',
  'Deploy strategy': 'Stratégie de déploiement',
  Deployed: 'Déployé',
  'Deploying…': 'Déploiement…',
  Deployment: 'Déploiement',
  'Deployment 4f2c1a9': 'Déploiement 4f2c1a9',
  'Deployment URL': 'URL de déploiement',
  'Deployment failed': 'Déploiement en échec',
  'Deployment succeeded': 'Déploiement réussi',
  'Deployment {id}': 'Déploiement {id}',
  'Deployment {release}': 'Déploiement {release}',
  Deployments: 'Déploiements',
  'Deployments · 24 h': 'Déploiements · 24 h',
  'Developers can deploy here.': 'Les développeurs peuvent y déployer.',
  Device: 'Appareil',
  'Disable two-factor authentication': 'Désactiver la double authentification',
  Disabled: 'Désactivé',
  Disk: 'Disque',
  'Read-only root': 'Racine en lecture seule',
  'Disk > 85%': 'Disque > 85 %',
  'Do nothing automatically': 'Ne rien faire automatiquement',
  'Docker cleanup': 'Nettoyage Docker',
  'Docker image': 'Image Docker',
  'Docker images': 'Images Docker',
  'Dockerfile · rootless BuildKit': 'Dockerfile · BuildKit rootless',
  'Dockerfile, Nixpacks or image': 'Dockerfile, Nixpacks ou image',
  'Dockerfile, Railpack, Nixpacks or image': 'Dockerfile, Railpack, Nixpacks ou image',
  Domain: 'Domaine',
  Domains: 'Domaines',
  Done: 'Terminé',
  Drain: 'Drainer',
  'Drain server': 'Drainer le serveur',
  'Drop-in MySQL replacement.': 'Remplacement compatible de MySQL.',
  Duration: 'Durée',
  'Each code works only once.': "Chaque code ne fonctionne qu'une fois.",
  'Each organization owns its servers, projects and members.':
    'Chaque organisation possède ses serveurs, ses projets et ses membres.',
  'Each server lists its own under Resources': 'Chaque serveur liste les siens dans Ressources',
  Edit: 'Modifiez',
  'Edit shipkeep.yml': 'Modifier shipkeep.yml',
  'Edit the public addresses of {name}': 'Modifier les adresses publiques de {name}',
  Email: 'E-mail',
  'Email invitations are not built yet. For now, add people who already have an account, under Members & access.':
    "Les invitations par e-mail ne sont pas encore construites. Pour l'instant, ajoutez des personnes qui ont déjà un compte, dans Membres et accès.",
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
  'Enter the 6-digit code sent to alex@atelier-nord.example.':
    'Entrez le code à 6 chiffres envoyé à alex@atelier-nord.example.',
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
  'Error page': "Page d'erreur",
  Errors: 'Erreurs',
  Event: 'Événement',
  Events: 'Événements',
  'Every application runs its last release': 'Chaque application sert sa dernière version',
  'Every approval is written to the audit log in the same transaction as the action.':
    "Chaque approbation est inscrite au journal d'audit dans la même transaction que l'action.",
  'Every change is recorded, newest first. If recording fails, the change fails too.':
    "Chaque changement est enregistré, du plus récent au plus ancien. Si l'enregistrement échoue, le changement échoue aussi.",
  'Every command is written in the same transaction as its audit entry: if the audit fails, the command is rolled back.':
    "Chaque commande est écrite dans la même transaction que son audit : si l'audit échoue, la commande est annulée.",
  'Every server sends heartbeats': 'Tous les serveurs envoient leur heartbeat',
  'Every session is recorded in the audit log, with the person, the target and the duration.':
    "Chaque session est enregistrée au journal d'audit, avec la personne, la cible et la durée.",
  'Exact ID.': 'ID exact.',
  'Exact name, such as deployment.created.': 'Nom exact, par exemple deployment.created.',
  Experimental: 'Expérimental',
  Expired: 'Expiré',
  Expires: 'Expire',
  'Expires after': 'Expire après',
  'Expires {date}.': 'Expiration : {date}.',
  'Export as JSON Lines': 'Exporter en JSON Lines',
  'Export logs': 'Exporter les logs',
  'Exporting…': 'Export…',
  'Expose via Cloudflare Tunnel': 'Exposer via Cloudflare Tunnel',
  Exposed: 'Exposé',
  'Exposed port': 'Port exposé',
  'Exposed ports': 'Ports exposés',
  'Exposes a port on the internet': 'Expose un port sur Internet',
  'Extend by 1 d': 'Prolonger 1 j',
  'External sign-in': 'Connexion externe',
  'Fast search engine.': 'Moteur de recherche rapide.',
  File: 'Fichier',
  'Files, calendar and contacts.': 'Fichiers, agenda et contacts.',
  Filter: 'Filtrer',
  'Filter audit events': "Filtrer les événements d'audit",
  'Filter by client': 'Filtre par client',
  Finished: 'Terminé',
  Firewall: 'Pare-feu',
  'First start': 'Premier démarrage',
  'Fix these configuration errors:': 'Corrigez ces erreurs de configuration :',
  'Fixed in': 'Corrigé dans',
  'Fixes VAT rounding': "Corrige l'arrondi TVA",
  'Follows the setting of your system.': 'Suit le réglage de votre système.',
  'Forgejo · internal': 'Forgejo · interne',
  Forgot: 'Oubli',
  'Forgot password': 'Mot de passe oublié',
  'Forgot?': 'Oublié ?',
  'Four steps, about 10 minutes. You can change everything later.':
    'Quatre étapes, environ 10 minutes. Vous pourrez tout changer ensuite.',
  Frankfurt: 'Francfort',
  Freed: 'Libéré',
  French: 'Français',
  Fri: 'ven.',
  'From (your local time)': 'Depuis (heure locale)',
  'From a repository with shipkeep.yml, or start from a template.':
    "Depuis un dépôt avec shipkeep.yml, ou en partant d'un modèle.",
  'From a shipkeep.yml': 'Depuis un shipkeep.yml',
  'From a source': 'Depuis une source',
  'Full log': 'Journal complet',
  'GET /invoices/2026-1104 200 38 ms': 'GET /factures/2026-1104 200 38 ms',
  'GET /invoices?page=3 200 61 ms': 'GET /factures?page=3 200 61 ms',
  General: 'Général',
  'Generate a 15-minute token and run one command on the machine.':
    'Générez un jeton de 15 minutes et lancez une commande sur la machine.',
  'Generate token': 'Générer le jeton',
  'Generic OIDC': 'OIDC générique',
  'Get setup key': 'Obtenir la clé de configuration',
  'Git sources': 'Sources Git',
  'Git sources, S3 storage, registries, cloud providers and access tokens shared by the organization.':
    "Sources Git, stockage S3, registres, fournisseurs cloud et jetons d'accès partagés par l'organisation.",
  'GitHub repository': 'Dépôt GitHub',
  'GitHub, GitLab, Gitea or a Docker image.': 'GitHub, GitLab, Gitea ou une image Docker.',
  'GitLab repository': 'Dépôt GitLab',
  'Gitea / Forgejo repository': 'Dépôt Gitea / Forgejo',
  'Give role': 'Donner le rôle',
  'Give someone a role': "Donner un rôle à quelqu'un",
  'Go to a page or a project': 'Aller à une page ou un projet',
  'Group resources from several projects to filter, deploy or restart them together.':
    'Regroupez des ressources de plusieurs projets pour les filtrer, les déployer ou les redémarrer ensemble.',
  Guest: 'Invité',
  'HMAC-SHA256 · X-Shipkeep-Signature header': 'HMAC-SHA256 · en-tête X-Shipkeep-Signature',
  'HMAC-signed POST': 'POST signé HMAC',
  'How to change it': 'Comment le changer',
  'HTTP → HTTPS redirect': 'Redirection HTTP → HTTPS',
  'Headless CMS.': 'CMS headless.',
  'Health check': 'Health check',
  'Health check /healthz 503 · previous release still serving':
    "Health check /healthz 503 · l'ancienne version sert toujours",
  'Healthy after': 'Saine après',
  'Hide changes': 'Masquer les changements',
  High: 'Élevées',
  Host: 'Hôte',
  'I have saved these codes': "J'ai enregistré ces codes",
  'I have saved this token': "J'ai enregistré ce jeton",
  Identifier: 'Identifiant',
  'Identity and SSO.': 'Identité et SSO.',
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
  'These apps use this database: {apps}. Remove it from their configuration and deploy them, or stop them, then delete it.':
    'Ces apps utilisent cette base : {apps}. Retirez-la de leur configuration et déployez-les, ou arrêtez-les, puis supprimez-la.',
  'This account already owns as many organizations as it may. Ask the operator of this installation for more.':
    "Ce compte possède déjà autant d'organisations qu'il le peut. Demandez-en davantage à l'opérateur de cette installation.",
  'This database already runs the newest version offered.':
    'Cette base tourne déjà sur la version la plus récente proposée.',
  'This database already runs.': 'Cette base tourne déjà.',
  'This database could not be read.': "Cette base n'a pas pu être lue.",
  'This database does not exist in this environment, or you cannot see it.':
    "Cette base n'existe pas dans cet environnement, ou vous ne pouvez pas la voir.",
  'This database holds {extra} more than its {size}. It keeps running, but {server} takes nothing new until some data is deleted.':
    'Cette base dépasse de {extra} ses {size}. Elle continue de tourner, mais {server} ne prend plus rien de nouveau tant que des données ne sont pas supprimées.',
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
  'Ignored at startup': 'Ignoré au lancement',
  Image: 'Image',
  'Image scanning': "Scan d'images",
  'Image vulnerabilities': 'Vulnérabilités images',
  'Images to keep': 'Images à conserver',
  Import: 'Importer',
  'Import a dump': 'Importer un dump',
  'Import from Coolify': 'Importer depuis Coolify',
  'In place': 'En place',
  'In-memory key-value store: cache, queue, sessions.':
    'Clé-valeur en mémoire : cache, file, sessions.',
  'Index on sku': 'Index sur sku',
  'Instance SMTP': "SMTP de l'instance",
  'Instance name': "Nom de l'instance",
  'Instance settings': "Réglages de l'instance",
  Instances: 'Instances',
  'Instances and placement': 'Instances et placement',
  Integrations: 'Intégrations',
  'Internal URL': 'URL interne',
  'Internal name: api-facturation.production.lumen.internal':
    'Nom interne : api-facturation.production.lumen.internal',
  'Internal tools': 'Outils internes',
  'Internal tools · read': 'Outils internes · lecture',
  Interval: 'Intervalle',
  Invitations: 'Invitations',
  Invite: 'Inviter',
  'Invoices and payments API': 'API des factures et paiements',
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
  'Its instances are rescheduled, then it leaves the fleet.':
    'Ses instances sont replacées puis il quitte la flotte.',
  'Its password is made for it and never shown: the applications that refer to it receive it.':
    "Son mot de passe est créé pour elle et jamais affiché : les applications qui l'utilisent le reçoivent.",
  'its processor is neither amd64 nor arm64': "son processeur n'est ni amd64 ni arm64",
  'Its releases, deployments and domains are deleted with it. The audit log is kept.':
    "Ses versions, ses déploiements et ses domaines sont supprimés avec elle. Le journal d'audit est conservé.",
  'Its routes and replicas are removed, and their room on the servers is freed. Releases and history are kept; deploying starts it again.':
    "Ses routes et ses répliques sont retirées, et leur place sur les serveurs est libérée. Les versions et l'historique sont conservés ; un déploiement la redémarre.",
  'JSON documents, flexible schema.': 'Documents JSON, schéma souple.',
  'JWT expired for client 4412': 'jeton JWT expiré pour client 4412',
  'Join token': "Jeton d'adhésion",
  'Keep it': 'Le garder',
  'Keep it out of your shell history.': "Gardez-le hors de l'historique du shell.",
  'Keep it running': 'La laisser tourner',
  'Keep the application': "Garder l'application",
  'Keep these somewhere safe outside Shipkeep. They are shown only once and stay here until you confirm you saved them or leave this page.':
    "Gardez-les en lieu sûr, hors de Shipkeep. Ils ne sont affichés qu'une fois et restent ici jusqu'à ce que vous confirmiez les avoir enregistrés ou que vous quittiez cette page.",
  'Key-only SSH, fail2ban, unattended-upgrades':
    'SSH par clé seulement, fail2ban, unattended-upgrades',
  Kind: 'Type',
  Labels: 'Étiquettes',
  Language: 'Langue',
  'Last 3 per app (rollback)': '3 dernières par app (rollback)',
  'Last activity': 'Dernière activité',
  'Last backup': 'Dernière sauvegarde',
  'Last deployment': 'Dernier déploiement',
  'Last handshake': 'Dernière poignée de main',
  'Last heartbeat': 'Dernier heartbeat',
  'Last run': 'Dernier passage',
  'Last sign-in': 'Dernière connexion',
  'Last used': 'Dernier usage',
  'Last used:': 'Dernier usage :',
  Latency: 'Latence',
  Latest: 'Dernière',
  'Latest runs': 'Derniers passages',
  'Latest version loaded. Your draft is unchanged; review it against the latest version.':
    'Dernière version chargée. Votre brouillon est inchangé ; vérifiez-le par rapport à cette version.',
  Lease: 'Bail',
  'Lease duration': 'Durée du bail',
  "Let's Encrypt certificate · renewed 12 d ago":
    "Certificat Let's Encrypt · renouvelé il y a 12 j",
  Lifetime: 'Durée de vie',
  'Lightweight Git forge.': 'Forge Git légère.',
  'Limit 1 GiB per replica': 'Limite 1 Gio par réplique',
  Limits: 'Limites',
  'Limits exports to 500 rows': 'Limite les exports à 500 lignes',
  'Linked apps': 'Apps liées',
  'Linked apps receive PG_FACTURES_URL automatically. The value is never shown in the interface.':
    "Les apps liées reçoivent PG_FACTURES_URL automatiquement. La valeur n'est jamais affichée dans l'interface.",
  'Linked apps will lose their connection.': 'Les apps liées perdront leur connexion.',
  'Load latest version': 'Charger la dernière version',
  'Load older actions': 'Charger les plus anciennes',
  'Load older events': 'Charger les plus anciens',
  'Load tokens again': 'Recharger les jetons',
  'Loading API tokens…': "Chargement des jetons d'API…",
  'Loading access…': 'Chargement des accès…',
  'Loading secrets…': 'Chargement des secrets…',
  'Loading tokens…': 'Chargement des jetons…',
  'Loading…': 'Chargement…',
  Location: 'Lieu',
  'Log export': 'Export des logs',
  'Log retention': 'Rétention des logs',
  Logs: 'Logs',
  'Logs and metrics are kept for 30 days. Alerts go out by email, Slack or webhook.':
    'Logs et métriques conservés 30 jours. Les alertes partent par e-mail, Slack ou webhook.',
  'Lost your device?': 'Appareil perdu ?',
  'Lowercase letters, digits and hyphens. Used in URLs.':
    'Minuscules, chiffres et tirets. Utilisé dans les URL.',
  'Lowercase, such as application.': 'En minuscules, par exemple application.',
  'Lumen · production · deployed on srv-par-1, srv-fra-2, srv-ams-3':
    'Lumen · production · déployée sur srv-par-1, srv-fra-2, srv-ams-3',
  Manage: 'Gérer',
  'Manage →': 'Gérer →',
  'Managed database · encrypted backups': 'Base gérée · sauvegardes chiffrées',
  'Managed databases, volumes and encrypted backups to your S3 storage.':
    'Bases gérées, volumes et sauvegardes chiffrées vers votre stockage S3.',
  'Marketing site': 'Site vitrine',
  'Marketing site · production': 'Site vitrine · production',
  'Measured by the agents every 30 seconds, kept for 30 days.':
    'Mesurées par les agents toutes les 30 secondes, conservées 30 jours.',
  Member: 'Membre',
  'Member added.': 'Membre ajouté.',
  'Member removed.': 'Membre retiré.',
  Members: 'Membres',
  'Members & access': 'Membres et accès',
  Memory: 'Mémoire',
  'Message queue.': 'File de messages.',
  'Metric alert': 'Alerte de métrique',
  'Metrics could not be read. They are tried again in 30 seconds.':
    "Les métriques n'ont pas pu être lues. Nouvel essai dans 30 secondes.",
  Metrics: 'Métriques',
  'Missed backup': 'Sauvegarde manquée',
  Modified: 'Modifié',
  Mon: 'lun.',
  'Moves all stateless resources to other servers, then pauses this one. Local volumes must be migrated separately.':
    "Déplace toutes les ressources sans état vers d'autres serveurs, puis met celui-ci en pause. Les volumes locaux doivent être migrés à part.",
  'Moving stateless replicas to healthy servers arrives with automatic failover (M4.5).':
    'Le déplacement des répliques sans état vers les serveurs sains arrive avec la bascule automatique (M4.5).',
  Name: 'Nom',
  'Name and use': 'Nom et usage',
  Network: 'Réseau',
  Never: 'Jamais',
  'Network in · out dashed': 'Réseau entrant · sortant en pointillé',
  'New application': 'Nouvelle application',
  'New environment': 'Nouvel environnement',
  'New invoices table': 'Nouveau tableau des factures',
  'New organization': 'Nouvelle organisation',
  'New password': 'Nouveau mot de passe',
  'New project': 'Nouveau projet',
  'New resource': 'Nouvelle ressource',
  'New role': 'Nouveau rôle',
  'New tag': 'Nouveau tag',
  'Newsletters and lists.': 'Newsletters et listes.',
  Next: 'Suivant',
  'No API tokens yet. Create one when a script or tool needs access.':
    "Aucun jeton d'API. Créez-en un quand un script ou un outil a besoin d'un accès.",
  'No account yet?': 'Pas encore de compte ?',
  'No active token.': 'Aucun jeton actif.',
  'No agent action yet. They appear here once a deployment runs.':
    "Aucune action de l'agent pour l'instant. Elles apparaissent ici dès qu'un déploiement s'exécute.",
  'No application yet': 'Aucune application',
  'No authenticator on this account? Then the email or password was wrong: go back to sign in.':
    "Pas d'application d'authentification sur ce compte ? Alors l'e-mail ou le mot de passe était faux : revenez à la connexion.",
  'No configuration changes to save.': 'Aucun changement de configuration à enregistrer.',
  'No data for this period yet.': 'Pas encore de données sur cette période.',
  'No deployment yet.': 'Aucun déploiement.',
  'No domain yet. Add one under domains: in shipkeep.yml.':
    'Aucun domaine. Ajoutez-en un sous domains: dans shipkeep.yml.',
  'No environment yet': 'Aucun environnement',
  'No environment yet.': 'Aucun environnement.',
  'No event yet.': 'Aucun événement.',
  'No events match these filters.': 'Aucun événement ne correspond à ces filtres.',
  'No heartbeat for 18 s · lease expires in 42 s':
    'Plus de heartbeat depuis 18 s · bail expire dans 42 s',
  'No heartbeat for {s} s': 'Plus de heartbeat depuis {s} s',
  'No instance running yet.': 'Aucune instance en marche.',
  'No new instances. Existing ones stay.': 'Plus aucune nouvelle instance. Les existantes restent.',
  'No project yet': 'Aucun projet',
  'No project yet.': 'Aucun projet.',
  'No public IP or open port': 'Sans IP publique ni port ouvert',
  'No requests measured in this period yet.': 'Aucune requête mesurée sur cette période.',
  'No resources for “': 'Aucune ressource pour «',
  'No resources for “{q}”.': 'Aucune ressource pour « {q} ».',
  'No role is selected.': 'Aucun rôle sélectionné.',
  'No secrets yet.': 'Aucun secret.',
  'No server can run this database:': 'Aucun serveur ne peut faire tourner cette base :',
  'No server connected yet': 'Aucun serveur connecté',
  'No server connected yet. Deployments cannot run until one is.':
    'Aucun serveur connecté. Les déploiements ne peuvent pas tourner sans lui.',
  'No server runs databases yet: add one first.':
    "Aucun serveur ne fait encore tourner de bases : ajoutez-en un d'abord.",
  'No server yet. Add one below.': 'Aucun serveur. Ajoutez-en un ci-dessous.',
  'no space left on the server': "il n'y a plus de place sur le serveur",
  'No token is selected.': 'Aucun jeton sélectionné.',
  'No token is tied to this project. Create one from your account security page.':
    "Aucun jeton n'est lié à ce projet. Créez-en un depuis la page de sécurité de votre compte.",
  'No variable yet. Declare them under env: and secrets: in shipkeep.yml.':
    'Aucune variable. Déclarez-les sous env: et secrets: dans shipkeep.yml.',
  'none yet': "aucune pour l'instant",
  'Not available yet: this part of Shipkeep is still being built.':
    'Pas encore disponible : cette partie de Shipkeep est en construction.',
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
  'Nov 3': '3 nov.',
  'Nov 4 02:00': '4 nov. 02:00',
  'Nov 5 02:00': '5 nov. 02:00',
  'Nov 5 03:00': '5 nov. 03:00',
  Observability: 'Observabilité',
  Oct: 'oct.',
  'Oct {day}': '{day} oct.',
  'On every push to the branch': 'À chaque push sur la branche',
  'On failure': 'En cas de panne',
  'One environment per pull request, destroyed on merge.':
    'Un environnement par pull request, détruit à la fusion.',
  'One environment per pull request, with lifetime, quota and an empty or cloned database. Deleted on merge.':
    'Un environnement par pull request, avec durée de vie, quota et base vide ou clonée. Supprimé à la fusion.',
  'One-click services': 'Services en un clic',
  'Only admins see the audit log.': "Seuls les admins voient le journal d'audit.",
  'Only image applications are supported.':
    "Seules les applications à partir d'une image sont prises en charge.",
  'Only my account profile': 'Seulement le profil de mon compte',
  'Only organization owners and administrators have access for now.':
    "Pour l'instant, seuls les propriétaires et administrateurs de l'organisation y ont accès.",
  Open: 'Ouvrir',
  'Open Members & access': 'Ouvrir Membres et accès',
  'Open a PR': 'Ouvrir une PR',
  'Open a pull request': 'Ouvrir une pull request',
  'Open a session in a server or a container. It goes through the agent: no SSH port is open.':
    "Ouvrez une session dans un serveur ou un conteneur. Elle passe par l'agent : aucun port SSH n'est ouvert.",
  'Open alerts': 'Alertes ouvertes',
  'Open menu': 'Ouvrir le menu',
  'Open sign-ups': 'Inscriptions ouvertes',
  'Open source fork of Redis, BSD licensed.': 'Fork open source de Redis, sous licence BSD.',
  'Open the audit log': "Ouvrir le journal d'audit",
  Operations: 'Opérations',
  'Or from S3': 'Ou depuis S3',
  Organization: 'Organisation',
  'Organization that owns the instance · 7 members · 4 projects':
    "Organisation propriétaire de l'instance · 7 membres · 4 projets",
  'Organization · Admin': 'Organisation · Admin',
  Organizations: 'Organisations',
  Origin: 'Origine',
  'Outbound mTLS · no SSH key stored': 'mTLS sortant · aucune clé SSH stockée',
  'Outgoing email': 'E-mail sortant',
  'Outgoing events': 'Événements sortants',
  Overview: "Vue d'ensemble",
  Owner: 'Propriétaire',
  'PDF 8789 generated · 1.2 MB': 'PDF 8789 généré · 1,2 Mo',
  'PDF cleanup': 'Nettoyage PDF',
  'PDF export invoice F-2026-1188 in 212 ms': 'export PDF facture F-2026-1188 en 212 ms',
  'PDF export of invoice F-2026-1188 in 212 ms': 'export PDF facture F-2026-1188 en 212 ms',
  'PITR backups': 'Sauvegardes PITR',
  'POST /factures 502 upstream timeout after 30 s':
    'POST /factures 502 upstream timeout après 30 s',
  'POST /invoices 502 upstream timeout after 30 s':
    'POST /factures 502 upstream timeout après 30 s',
  Package: 'Paquet',
  'Page {n}': 'Page {n}',
  'Paris · Hetzner CPX41 · 8 vCPU · 16 GiB · Ubuntu 24.04 · 10.42.0.1':
    'Paris · Hetzner CPX41 · 8 vCPU · 16 Gio · Ubuntu 24.04 · 10.42.0.1',
  Password: 'Mot de passe',
  'Password manager.': 'Gestionnaire de mots de passe.',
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
  'Payment reminders': 'Relances impayés',
  'Peak of 940 ms at 10:41 · alert sent': 'Pic à 940 ms à 10:41 · alerte envoyée',
  Peer: 'Pair',
  'Per replica. Placement takes it into account when choosing a server.':
    'Par réplique. Le placement en tient compte pour choisir un serveur.',
  Period: 'Période',
  Permissions: 'Permissions',
  'Persistent storage': 'Stockage persistant',
  Placement: 'Placement',
  'Placement labels': 'Étiquettes de placement',
  Platform: 'Plateforme',
  'Point each domain at a public address of a server running this application. Administrators set these addresses on the Servers page. Certificates are issued automatically once it answers on ports 80 and 443, and renewed about 30 days before they expire. The certificate shown is the one that expires first among the servers.':
    "Faites pointer chaque domaine vers une adresse publique d'un serveur qui fait tourner l'application. Les administrateurs renseignent ces adresses dans la page Serveurs. Les certificats sont émis automatiquement dès qu'il répond sur les ports 80 et 443, puis renouvelés environ 30 jours avant leur expiration. Le certificat affiché est celui qui expire le premier parmi les serveurs.",
  'Points at': 'Pointe vers',
  'To do': 'À faire',
  Unknown: 'Inconnu',
  '{name} · you are {role}': '{name} · vous êtes {role}',
  '{n} application deployed.': '{n} application déployée.',
  '{n} applications deployed.': '{n} applications déployées.',
  'You keep administering the organization. Your session is renewed, and theirs ends: they sign in again as an owner.':
    "Vous continuez d'administrer l'organisation. Votre session est renouvelée et la sienne prend fin : la personne se reconnecte en tant que propriétaire.",
  '{n} days left': '{n} jours restants',
  'expires in {n} days': 'expire dans {n} jours',
  'expires today': "expire aujourd'hui",
  'expires tomorrow': 'expire demain',
  'no recent reading': 'aucune lecture récente',
  'renewal late, {n} days left': 'renouvellement en retard, {n} jours restants',
  'PostgreSQL 17.2 · Client Lumen · production · srv-par-1 · volume pg-factures-data 18 GiB':
    'PostgreSQL 17.2 · Client Lumen · production · srv-par-1 · volume pg-factures-data 18 Gio',
  'Postgres, auth and storage.': 'Postgres, auth et stockage.',
  Preview: 'Preview',
  'Preview environments are not built yet: these settings are kept for when they are.':
    'Les environnements de preview ne sont pas encore construits : ces réglages sont gardés pour eux.',
  'Preview · sample data': "Aperçu · données d'exemple",
  'Previews per PR': 'Previews par PR',
  Previous: 'Précédent',
  'Previous images stay ready. Rolling back rebuilds nothing.':
    'Les images précédentes restent prêtes. Revenir ne reconstruit rien.',
  'Pricing page': 'Page tarifs',
  Primary: 'Principal',
  'Primary node Paris': 'Nœud principal Paris',
  'Privacy-friendly web analytics.': 'Analytique web respectueuse de la vie privée.',
  'Private repository (deploy key)': 'Dépôt privé (clé de déploiement)',
  'Production is protected: a deployment or a secret change requires admin approval.':
    "Production est protégée : un déploiement ou un changement de secret demande l'accord d'un admin.",
  Profile: 'Profil',
  Project: 'Projet',
  'Project API tokens': "Jetons d'API du projet",
  "Project administrators can then see and revoke it, and it is deleted with the project. You need to manage the project's members to do this.":
    'Les administrateurs du projet peuvent alors le voir et le révoquer, et il est supprimé avec le projet. Il vous faut le droit de gérer les membres du projet pour cela.',
  'Project members': 'Membres du projet',
  'Project sections': 'Sections du projet',
  'Project · env.': 'Projet · env.',
  Projects: 'Projets',
  Protected: 'Protégé',
  'Protected environment': 'Environnement protégé',
  'Protected: only administrators deploy and set secrets':
    'Protégé : seuls les administrateurs déploient et gèrent les secrets',
  'Protected: only administrators deploy here and set its secrets.':
    'Protégé : seuls les administrateurs y déploient et y définissent les secrets.',
  Provider: 'Fournisseur',
  'Proxy and certificates': 'Proxy et certificats',
  'Public Git repository': 'Dépôt Git public',
  'Public access': 'Accès public',
  'Public address': 'Adresse publique',
  'Public addresses': 'Adresses publiques',
  'Public addresses of {name}': 'Adresses publiques de {name}',
  'Public or private projects, webhooks and previews per merge request.':
    'Projets publics ou privés, webhooks et previews par merge request.',
  Queued: 'En file',
  'Read account profile': 'Lire le profil du compte',
  'Read and export the audit log': "Lire et exporter le journal d'audit",
  'Read environments, applications and deployments':
    'Lire les environnements, applications et déploiements',
  'Read projects': 'Lire les projets',
  'Read the organization': "Lire l'organisation",
  'Table of the recent deployments': 'Tableau des déploiements récents',
  'Recent deployments': 'Déploiements récents',
  Recipients: 'Destinataires',
  'Recovery code': 'Code de récupération',
  'Recovery codes': 'Codes de récupération',
  Redeploy: 'Redéployer',
  'Redeploy all': 'Redéployer tout',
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
  'Remaining lifetime': 'Durée de vie restante',
  'Remembered it?': 'Vous vous en souvenez ?',
  Remove: 'Retirer',
  'Remove member': 'Retirer le membre',
  'Remove role': 'Retirer le rôle',
  'Remove role of {email}': 'Retirer le rôle de {email}',
  'Remove server': 'Retirer le serveur',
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
  'Requests / min': 'Requêtes / min',
  'Requests served · all apps': 'Requêtes servies · toutes apps',
  'Requests · 5xx in red': 'Requêtes · 5xx en rouge',
  'Requests measured in the last minutes are charted at the next step.':
    'Les requêtes des dernières minutes apparaissent au prochain pas du graphique.',
  'Required approvals': 'Approbations requises',
  Rescan: 'Relancer le scan',
  'Resend code': 'Renvoyer le code',
  'Resend the code': 'Renvoyer le code',
  Resource: 'Ressource',
  'Resource limits': 'Limites de ressources',
  'Response time · mean': 'Temps de réponse · moyen',
  Resources: 'Ressources',
  Restart: 'Redémarrer',
  Restore: 'Restaurer',
  'Restore from backup': 'Restaurer depuis une sauvegarde',
  'Restore in place': 'Restaurer en place',
  Result: 'Résultat',
  Retention: 'Rétention',
  'Retries before failure': 'Essais avant échec',
  Retry: 'Réessayer',
  'Review changes': 'Vérifier les changements',
  Revoke: 'Révoquer',
  'Revoke API token': "Révoquer le jeton d'API",
  'Revoke agent': "Révoquer l'agent",
  'Revoke an API token': "Révoquer un jeton d'API",
  'Revoke token': 'Révoquer le jeton',
  'Revoke token {name}': 'Révoquer le jeton {name}',
  Revoked: 'Révoqué',
  Role: 'Rôle',
  'Role changed.': 'Rôle modifié.',
  'Role given.': 'Rôle attribué.',
  'Role removed.': 'Rôle retiré.',
  Roles: 'Rôles',
  'Roles per environment': 'Rôles par environnement',
  'Roles per organization and per project. Changing a role or removing someone ends their sessions and invalidates their API tokens.':
    "Rôles par organisation et par projet. Changer un rôle ou retirer quelqu'un ferme ses sessions et invalide ses jetons d'API.",
  'Roles per organization, per project and per environment. Protected environments accept administrators only.':
    "Rôles par organisation, par projet et par environnement. Les environnements protégés n'acceptent que les administrateurs.",
  'Roles per project': 'Rôles par projet',
  'Roll back': 'Revenir',
  'Roll back to 9c41e07': 'Revenir à 9c41e07',
  'Roll back to {release}': 'Revenir à {release}',
  Rollback: 'Retour arrière',
  "Rolling back deploys that version's image and configuration again, without its release command. Database migrations are not undone.":
    'Revenir à une version redéploie son image et sa configuration, sans sa commande de release. Les migrations de base de données ne sont pas annulées.',
  'Room for data': 'Place pour les données',
  'Rootless BuildKit': 'BuildKit rootless',
  'Rootless BuildKit · cache 82%': 'BuildKit rootless · cache 82 %',
  'Routes and replicas removed': 'Routes et répliques retirées',
  Rules: 'Règles',
  Run: 'Exécution',
  'Run language models locally.': 'Modèles de langage en local.',
  'RunReleaseTask · 3 migrations applied': 'RunReleaseTask · 3 migrations appliquées',
  'Running digest': 'Empreinte en service',
  Runs: 'Exécutions',
  'Runs once before switchover': 'Exécutée une fois avant la bascule',
  'S3 storage': 'Stockage S3',
  'S3-compatible object storage.': 'Stockage objet compatible S3.',
  'Same configuration.': 'Configuration identique.',
  'Sample data from the design: this screen is not connected to the control plane yet.':
    "Données d'exemple de la maquette : cet écran n'est pas encore relié au plan de contrôle.",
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
  'Scan every built image': 'Scanner chaque image construite',
  'Scan images at build': 'Scan des images au build',
  'Scanned images': 'Images scannées',
  Schedule: 'Horaire',
  'Scheduled backups': 'Sauvegardes planifiées',
  'Scheduled tasks': 'Tâches planifiées',
  Scope: 'Portée',
  'Scroll horizontally to see all columns, including token actions.':
    'Faites défiler horizontalement pour voir toutes les colonnes, y compris les actions sur les jetons.',
  Search: 'Rechercher',
  'Search among': 'Rechercher parmi',
  'Search {n} resources': 'Rechercher parmi {n} ressources',
  'Secret values are set in the environment, under Variables and secrets.':
    "Les valeurs des secrets se définissent dans l'environnement, sous Variables et secrets.",
  Secrets: 'Secrets',
  'Secrets are write-only: encrypted, never read back by the interface, sent only to the agent that uses them.':
    "Les secrets sont en écriture seule : chiffrés, jamais relus par l'interface, transmis uniquement à l'agent qui les utilise.",
  Security: 'Sécurité',
  'Security settings changed': 'Réglages de sécurité modifiés',
  'Send code': 'Envoyer le code',
  Sender: 'Expéditeur',
  Sending: 'Envoi',
  Server: 'Serveur',
  'Server name': 'Nom du serveur',
  Servers: 'Serveurs',
  'Servers ready': 'Serveurs prêts',
  'Servers run the agent and host your applications. None accepts an inbound connection from the panel.':
    "Les serveurs font tourner l'agent et hébergent vos applications. Aucun ne reçoit de connexion du panneau.",
  'Servers run the agent and host your applications. None accepts connections from the panel.':
    "Les serveurs font tourner l'agent et hébergent vos applications. Aucun ne reçoit de connexion du panneau.",
  "Service templates come from Coolify's Compose catalog (Apache-2.0), imported with attribution. Trademarks mentioned belong to their owners.":
    'Les modèles de services viennent du catalogue Compose de Coolify (Apache-2.0), importés avec attribution. Les marques citées appartiennent à leurs propriétaires.',
  'Service · 3 containers': 'Service · 3 conteneurs',
  'Session recorded in the audit log. The terminal goes through the agent: no SSH port is open.':
    "Session enregistrée au journal d'audit. Le terminal passe par l'agent : aucun port SSH n'est ouvert.",
  Set: 'Définir',
  'Set and remove secrets': 'Définir et retirer des secrets',
  'Set secret': 'Définir le secret',
  'Set up two-factor authentication': 'Configurer la double authentification',
  'Set up your authenticator': "Configurez votre application d'authentification",
  Settings: 'Réglages',
  'Settings saved.': 'Réglages enregistrés.',
  Severity: 'Gravité',
  'Shared variables': 'Variables partagées',
  'Shipkeep <no-reply@atelier-nord.example>': 'Shipkeep <ne-pas-repondre@atelier-nord.example>',
  'Shipkeep CLI': 'CLI shipkeep',
  'Shipkeep agent': 'Agent shipkeep',
  'Shipkeep home': 'Accueil Shipkeep',
  'Shipkeep reads the file from the repository and creates the app, its databases and its domains in one go.':
    "Shipkeep lit le fichier du dépôt et crée l'app, ses bases et ses domaines d'un coup.",
  'Shipkeep update': 'Mise à jour Shipkeep',
  'Shipkeep · default': 'Shipkeep · par défaut',
  'Shop and back office.': 'Boutique et back-office.',
  'Show changes': 'Afficher les changements',
  'Show more members': 'Afficher plus de membres',
  'Show more people': 'Afficher plus de personnes',
  'Show more tokens': 'Afficher plus de jetons',
  'Sign in': 'Se connecter',
  'Sign in to manage your account security.':
    'Connectez-vous pour gérer la sécurité de votre compte.',
  'Sign in to see your organizations.': 'Connectez-vous pour voir vos organisations.',
  'Sign in to your control plane.': 'Connectez-vous à votre plan de contrôle.',
  'Sign out': 'Se déconnecter',
  'Sign up': 'Inscription',
  'Sign-in with {provider} is coming. Use your email and password for now.':
    "La connexion avec {provider} arrive. Utilisez votre e-mail et votre mot de passe pour l'instant.",
  'Signed Stripe webhooks': 'Webhooks Stripe signés',
  'Signing out…': 'Déconnexion…',
  'Simple site statistics.': 'Statistiques de site simples.',
  Size: 'Taille',
  'Skip to content': 'Aller au contenu',
  Slug: 'Slug',
  Source: 'Source',
  Spread: 'Répartition',
  'stale lease epoch': 'le serveur a changé de bail entre-temps',
  Standard: 'Standard',
  'Start again': 'Recommencer',
  'Start command': 'Commande de démarrage',
  'Start period': 'Délai de démarrage',
  'Starting…': 'Démarrage…',
  State: 'État',
  Status: 'Statut',
  Stop: 'Arrêter',
  'Stop database': 'Arrêter la base',
  'Stop it first: an application is deleted only when nothing of it runs.':
    "Arrêtez-la d'abord : une application n'est supprimée que lorsque plus rien d'elle ne tourne.",
  'Stop it now': "L'arrêter maintenant",
  'Stop of {release}': 'Arrêt de {release}',
  'Stop service': 'Arrêter le service',
  Start: 'Démarrer',
  'Start the application': "Démarrer l'application",
  'Start {release}': 'Démarrer {release}',
  'Stop the application': "Arrêter l'application",
  'Maintenance shows visitors a page while the replicas keep running. Stopping frees the servers and keeps everything else. Deleting cannot be undone.':
    'La maintenance montre une page aux visiteurs pendant que les répliques continuent de tourner. Arrêter libère les serveurs et conserve tout le reste. Supprimer est irréversible.',
  'Stop the database': 'Arrêter la base',
  'Stopping…': 'Arrêt…',
  Storage: 'Stockage',
  'Stored SSH keys': 'Clés SSH stockées',
  Stream: 'Flux',
  'Stripe webhook invoice.paid processed': 'webhook stripe invoice.paid traité',
  'Stripe webhook invoice.paid verified': 'webhook Stripe invoice.paid vérifié',
  Summary: 'Résumé',
  Sun: 'dim.',
  'Suspect or down server': 'Serveur suspect ou down',
  'Suspect server': 'Serveur suspect',
  Switchover: 'Bascule',
  System: 'Système',
  'System updates': 'Mises à jour système',
  'TOTP · enabled': 'TOTP · activée',
  Target: 'Cible',
  'Target ID': 'ID de la cible',
  'Target type': 'Type de cible',
  Targets: 'Cibles',
  'Team chat.': "Messagerie d'équipe.",
  'Team page': 'Page équipe',
  Telemetry: 'Télémétrie',
  'The API token has been revoked.': "Le jeton d'API a été révoqué.",
  'The IPv4 and IPv6 addresses visitors reach this server on, one per line, at most {n}. The application page compares each domain with them.':
    "Les adresses IPv4 et IPv6 par lesquelles les visiteurs joignent ce serveur, une par ligne, {n} au plus. La page de l'application compare chaque domaine avec elles.",
  'The account must already exist and have a verified email.':
    'Le compte doit déjà exister, avec un e-mail vérifié.',
  'The agent calls the control plane over outbound mTLS. No inbound port, no SSH key.':
    "L'agent appelle le plan de contrôle en mTLS sortant. Aucun port entrant, aucune clé SSH.",
  'The agent checks its lease epoch and stops its stateful containers before any other action.':
    "L'agent vérifie son époque de bail et arrête ses conteneurs avec état avant toute autre action.",
  'The application name cannot be changed.': "Le nom de l'application ne peut pas être modifié.",
  'The certificate is revoked; the agent can no longer connect.':
    "Le certificat est révoqué, l'agent ne peut plus se connecter.",
  'The closed list of typed actions agents ran for this app. No free-form shell commands.':
    "La liste fermée d'actions typées que les agents ont exécutées pour cette app. Aucune commande shell libre.",
  'The configuration changed since you opened it. Your draft has been kept.':
    "La configuration a changé depuis que vous l'avez ouverte. Votre brouillon a été conservé.",
  'The configuration exceeds 64 KiB.': 'La configuration dépasse 64 Kio.',
  'The configuration is invalid:': 'La configuration est invalide :',
  'The configuration of this application. Saving checks it against the schema and against changes made meanwhile.':
    "La configuration de cette application. L'enregistrement la vérifie contre le schéma et contre les changements faits entre-temps.",
  'The current database will be replaced. A backup is taken right before. Type':
    'La base actuelle sera remplacée. Une sauvegarde est prise juste avant. Tapez',
  'The current database will be replaced. A backup is taken right before. Type {name} to confirm.':
    'La base actuelle sera remplacée. Une sauvegarde est prise juste avant. Tapez {name} pour confirmer.',
  'The export holds the most recent 10,000 events. Narrow the period to export older ones.':
    "L'export contient les 10 000 événements les plus récents. Réduisez la période pour exporter les plus anciens.",
  'The first account becomes the organization owner.':
    "Le premier compte devient propriétaire de l'organisation.",
  'The full journal is on the Audit log screen.':
    "Le journal complet est dans l'écran Journal d'audit.",
  'The full log is on the Audit log screen.':
    "Le journal complet est dans l'écran Journal d'audit.",
  'The lease expires: the server is down.': 'Le bail expire : le serveur est hors service.',
  'The lease expires: the server is down. Stateless instances are rescheduled onto healthy servers.':
    'Le bail expire : le serveur est down. Les instances sans état sont replacées sur les serveurs sains.',
  'The most widely used CMS.': 'Le CMS le plus répandu.',
  'The previous release keeps serving': "L'ancienne version sert toujours",
  'The previous result is uncertain. Start again before submitting a new request.':
    "Le résultat précédent est incertain. Recommencez avant d'envoyer une nouvelle demande.",
  'The repository differs from the control plane. On the next deployment, the repository wins.':
    "Le dépôt diffère du plan de contrôle. Au prochain déploiement, le dépôt l'emporte.",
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
  "The server's builder does not answer. To add it, run the installer that set up the server again with --migrate yes: on a server, the command of its Servers page; on the machine of the control plane, the control plane's installer (docs/INSTALL.md, Upgrade). Otherwise, inspect journalctl -u shipkeep-build on that server.":
    "Le builder du serveur ne répond pas. Pour l'ajouter, relancez avec --migrate yes l'installeur qui a mis le serveur en place : sur un serveur, la commande de sa page Serveurs ; sur la machine du plan de contrôle, l'installeur du plan de contrôle (docs/INSTALL.md, Upgrade). Sinon, consultez journalctl -u shipkeep-build sur ce serveur.",
  "The server refused to pull the image: its Docker daemon does not go through Shipkeep's egress proxy, which keeps a registry from reaching the server's own network. Run the server installer again with --migrate yes to restore it.":
    "Le serveur a refusé de récupérer l'image : son démon Docker ne passe pas par le proxy de sortie de Shipkeep, qui empêche un registre d'atteindre le réseau du serveur lui-même. Relancez l'installeur du serveur avec --migrate yes pour le rétablir.",
  'The server could not pull the image: its disk is full.':
    "Le serveur n'a pas pu récupérer l'image : son disque est plein.",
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
  'This week': 'Cette semaine',
  'Three environments. Production is protected: deployments and secrets require approval.':
    'Trois environnements. La production est protégée : déploiements et secrets demandent une approbation.',
  Thu: 'jeu.',
  'Tie this token to the project': 'Lier ce jeton au projet',
  'Tied to a project': 'Lié à un projet',
  Time: 'Heure',
  'Time zone': 'Fuseau horaire',
  Timeout: 'Délai',
  'To a new database': 'Vers une nouvelle base',
  'Token name': 'Nom du jeton',
  'Token pages': 'Pages de jetons',
  'Too many attempts. Wait before trying again.':
    'Trop de tentatives. Patientez avant de réessayer.',
  'Tracked commit': 'Commit suivi',
  'Tracked repository and branch. The webhook is signed and verified on every push.':
    'Dépôt et branche suivis. Le webhook est signé et vérifié à chaque push.',
  Transfer: 'Transférer',
  'Transfer ownership': 'Transférer la propriété',
  'Trigger a deployment from your CI, or get notified.':
    'Déclencher un déploiement depuis votre CI, ou être notifié.',
  'Trigger threshold': 'Seuil de déclenchement',
  'Trivy scan result for all images in service.':
    'Résultat du scan Trivy de toutes les images en service.',
  'Try again in {s} seconds.': 'Réessayez dans {s} secondes.',
  Tue: 'mar.',
  'Tunnel token': 'Jeton du tunnel',
  'Two-factor authentication': 'Double authentification',
  'Two-factor authentication is disabled.': 'La double authentification est désactivée.',
  'Two-factor authentication is enabled.': 'La double authentification est activée.',
  'Two-factor status is unavailable. Check again before making changes.':
    "L'état de la double authentification est indisponible. Vérifiez à nouveau avant toute modification.",
  Type: 'Type',
  'Type the database name': 'Tapez le nom de la base',
  'Type this to confirm:': 'Tapez ceci pour confirmer :',
  'Unhealthy after': 'Défaillante après',
  'Unique within the environment': "Unique dans l'environnement",
  'Unique within the project': 'Unique dans le projet',
  Updated: 'Modifié',
  Updates: 'Mises à jour',
  'Upgrade to Node 22': 'Passe à Node 22',
  'Upgrade to nodemailer 7': 'Passe à nodemailer 7',
  'Uptime monitoring.': 'Surveillance de disponibilité.',
  'Use 15–128 characters and remove unsupported characters.':
    'Utilisez 15 à 128 caractères et retirez les caractères non pris en charge.',
  'Use 15–128 characters. Spaces and long passphrases are welcome.':
    '15 à 128 caractères. Les espaces et les longues phrases de passe sont bienvenus.',
  'Use a name between 1 and 64 characters, without invisible characters.':
    'Utilisez un nom de 1 à 64 caractères, sans caractères invisibles.',
  'Use a recovery code': 'Utiliser un code de récupération',
  'Use an account or a token that can only read the images this organization runs.':
    'Utilisez un compte ou un jeton qui peut seulement lire les images que cette organisation exécute.',
  Used: 'Utilisé',
  'Used by': 'Utilisé par',
  User: 'Utilisateur',
  'User key': 'Clé utilisateur',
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
  'Verify by restoring every night': 'Vérifier en restaurant chaque nuit',
  'Verify your email': 'Vérifiez votre e-mail',
  Version: 'Version',
  'View all': 'Tout voir',
  'View all →': 'Tout voir →',
  'View diff': 'Voir le diff',
  'Visible to administrators': 'Visible par les administrateurs',
  Volume: 'Volume',
  'volume {name}': 'volume {name}',
  Volumes: 'Volumes',
  'Volumes and backups': 'Volumes et sauvegardes',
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
  'The data of this application is on a server that was removed. It was not started on another one, where it would start without that data. To start it empty, give its volumes other names in the configuration.':
    "Les données de cette application sont sur un serveur qui a été retiré. Elle n'a pas été démarrée sur un autre, où elle démarrerait sans ces données. Pour la démarrer vide, donnez d'autres noms à ses volumes dans la configuration.",
  'The volumes of this application are on different servers, so no server can run it with all its data. Remove one of them from the configuration, or give it another name to start with it empty.':
    "Les volumes de cette application sont sur des serveurs différents : aucun ne peut la faire tourner avec toutes ses données. Retirez l'un d'eux de la configuration, ou donnez-lui un autre nom pour qu'il commence vide.",
  'Volumes mounted into containers. An app with a volume stays attached to its server.':
    'Volumes montés dans les conteneurs. Une app avec volume reste attachée à son serveur.',
  Vulnerabilities: 'Vulnérabilités',
  "We'll send you a code to choose a new one.":
    'Nous vous envoyons un code pour en choisir un nouveau.',
  'Web agency · Lyon': 'Agence web · Lyon',
  Wed: 'mer.',
  'Welcome back': 'Bon retour',
  'Welcome to Shipkeep': 'Bienvenue sur Shipkeep',
  'What is offered depends on the choice above: deploying and secrets need an environment. A token can never do more than you can.':
    'Les permissions proposées dépendent du choix ci-dessus : déployer et gérer les secrets demandent un environnement. Un jeton ne peut jamais faire plus que vous.',
  'When a server is lost': 'Quand un serveur est perdu',
  'Where and when to notify the team.': "Où et quand prévenir l'équipe.",
  'Where replicas run. Shipkeep spreads them across servers when it can.':
    'Où tournent les répliques. Shipkeep les répartit sur plusieurs serveurs quand il le peut.',
  'Where replicas run. Shipkeep spreads them across several servers and reschedules them in under 90 s if one goes down.':
    "Où tournent les répliques. Shipkeep les répartit sur plusieurs serveurs et les replace en moins de 90 s si l'un tombe.",
  'Where the image comes from. Repository builds and push webhooks arrive with Git sources.':
    "D'où vient l'image. Les builds depuis un dépôt et les webhooks de push arrivent avec les sources Git.",
  'WireGuard mesh': 'Maillage WireGuard',
  'WireGuard mesh 10.42.0.0/24 · 15 active tunnels':
    'Maillage WireGuard 10.42.0.0/24 · 15 tunnels actifs',
  'WireGuard range': 'Plage WireGuard',
  'Without a heartbeat, the server becomes suspect.': 'Sans heartbeat, le serveur devient suspect.',
  'Without a heartbeat, the server becomes suspect. Routing stops sending it new requests.':
    'Sans heartbeat, le serveur devient suspect. Le routage cesse de lui envoyer de nouvelles requêtes.',
  'Without cutting the linked apps': 'Sans couper les apps liées',
  'Without protection, developers can deploy here, set secrets and open container sessions.':
    'Sans protection, les développeurs peuvent déployer ici, définir des secrets et ouvrir des sessions dans les conteneurs.',
  'Workflow automation.': 'Automatisation de workflows.',
  'Working…': 'En cours…',
  'You are not a member of any organization yet.':
    "Vous n'êtes membre d'aucune organisation pour l'instant.",
  'Your API token has been created.': "Votre jeton d'API a été créé.",
  'Your API tokens': "Vos jetons d'API",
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
  'Your self-hosted forge, with webhooks and previews.':
    'Votre forge auto-hébergée, avec webhooks et previews.',
  'Your session could not be checked. Try again when the service is available.':
    "Votre session n'a pas pu être vérifiée. Réessayez quand le service sera disponible.",
  'a server running it': "un serveur qui l'exécute",
  'action StopContainer refused · lease expired on srv-fra-4 side':
    'action StopContainer refusée · bail expiré côté srv-fra-4',
  active: 'actif',
  admin: 'admin',
  agent: 'agent',
  all: 'toutes',
  'api-facturation · production · “Adds PDF export” · triggered by Inès L. via push to main':
    "api-facturation · production · « Ajoute l'export PDF » · déclenché par Inès L. via push sur main",
  'as reported by the agents': 'selon les agents',
  'atelier-nord.example and blog.': 'atelier-nord.example et blog.',
  'auto deploy on develop': 'déploiement auto sur develop',
  'automatic placement': 'placement automatique',
  available: 'disponible',
  'available · incl. 1 security': 'disponibles · dont 1 sécurité',
  average: 'moyenne',
  'backed up 8 h ago': 'sauvegardées il y a 8 h',
  'backups-cold': 'backups-froid',
  'base-hardening': 'durcissement-base',
  'before v0.1.0-rc.2': 'avant v0.1.0-rc.2',
  building: 'build',
  built: 'construit',
  'by design': 'par conception',
  'cache 82% · srv-ams-6': 'cache 82 % · srv-ams-6',
  cancelled: 'annulé',
  'cannot tell yet': "indéterminé pour l'instant",
  'cannot tell: address not set': 'indéterminé : adresse absente',
  'ci-github · expires 05/02': 'ci-github · expire le 05/02',
  'client-billed': 'client-facturé',
  'cloned database': 'base clonée',
  'cloud-init scripts': 'Scripts cloud-init',
  'conflicting retry': 'nouvel essai en conflit',
  connected: 'connectés',
  'continuously renewed': 'renouvelé en continu',
  'cp.atelier-nord.example · Shipkeep v0.1.0-rc.2 · control plane on srv-cp-1':
    'cp.atelier-nord.example · Shipkeep v0.1.0-rc.2 · plan de contrôle sur srv-cp-1',
  critical: 'critique',
  current: 'actuelle',
  day: 'jour',
  days: 'jours',
  'deadline exceeded': 'délai dépassé',
  default: 'par défaut',
  'deployment in progress': 'déploiement en cours',
  deploys: 'déploie',
  developer: 'développeur',
  disabled: 'désactivé',
  'disk > 80%': 'disque > 80 %',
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
  'release download failed': 'téléchargement de la version impossible',
  'another upgrade not confirmed yet': 'une autre mise à jour attend sa confirmation',
  'build failed': 'build en échec',
  'build took too long': 'build trop long',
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
  'docker cleanup · 4.2 GiB freed': 'docker cleanup · 4,2 Gio libérés',
  down: 'hors service',
  draining: 'drainage',
  'drop a .sql, .dump or .tar.gz': 'glissez un .sql, .dump ou .tar.gz',
  'empty database': 'base vide',
  enabled: 'activé',
  encrypted: 'chiffré',
  'encrypted · verified': 'chiffrée · vérifiée',
  enrolling: 'inscription',
  'epoch {n}': 'époque {n}',
  'every 5 s': 'toutes les 5 s',
  'every night · S3': 'chaque nuit · S3',
  'exit code {code}': 'code de sortie {code}',
  expired: 'expiré',
  'expired JWT for client 4412': 'jeton JWT expiré pour client 4412',
  'expires 01/03/2027': 'expire le 01/03/2027',
  'expires 05/02/2027': 'expire le 05/02/2027',
  'expires 12/12/2026': 'expire le 12/12/2026',
  'expires 20/11/2026': 'expire le 20/11/2026',
  'expires in 21 d · auto rotation at D-7': 'expire dans 21 j · rotation auto à J-7',
  'expires soon': 'expire bientôt',
  'expires {date}': 'expire le {date}',
  "factures-pdf is a local volume: this app's replicas stay on srv-par-1 until it is migrated to S3.":
    "factures-pdf est un volume local : les répliques de cette app restent sur srv-par-1 tant qu'il n'est pas migré vers S3.",
  degraded: 'dégradée',
  failed: 'échec',
  'failed · Nov 1': 'échec · 1 nov.',
  'failed · S3 403': 'échec · S3 403',
  'finished in 74 s': 'terminé en 74 s',
  'from environment': "via l'environnement",
  'from organization': "via l'organisation",
  'from project': 'via le projet',
  'front-lumen pr-207 · TTL reached': 'front-lumen pr-207 · TTL atteint',
  generated: 'générée',
  'git.atelier-nord.example · 9 repositories': 'git.atelier-nord.example · 9 dépôts',
  'health check': 'health check',
  healthy: 'sain',
  high: 'élevée',
  'if enabled': 'si activée',
  'image not found': 'image introuvable',
  'image pushed · registry.internal/api-facturation:4f2c1a9':
    'image poussée · registry.internal/api-facturation:4f2c1a9',
  'in 1 image': 'dans 1 image',
  'in 2 d': 'dans 2 j',
  'in 23 d': 'dans 23 j',
  'in 6 d': 'dans 6 j',
  'in 64 d': 'dans 64 j',
  'in 78 d': 'dans 78 j',
  'in 81 d': 'dans 81 j',
  'in 9 d · renewal': 'dans 9 j · renouvellement',
  'in progress ·': 'en cours ·',
  'inbound: 80, 443 · outbound: 7443, 51820': 'entrant : 80, 443 · sortant : 7443, 51820',
  internal: 'interne',
  'invalid input': 'entrée invalide',
  invalidated: 'invalidé',
  invoices: 'factures',
  'is where it will run.': "est l'endroit où elle tournera.",
  'last 8 h ago · 2.1 GiB': 'dernière il y a 8 h · 2,1 Gio',
  'last reconnect 3 d ago': 'dernière reconnexion il y a 3 j',
  'lease superseded': 'bail remplacé',
  linked: 'liée',
  'linked · pg-factures': 'lié · pg-factures',
  live: 'en ligne',
  'not a scratch volume': "pas un volume d'essai",
  'not running': 'ne tourne pas',
  'lookup failed': 'résolution impossible',
  'malformed request': 'requête mal formée',
  'managed by Shipkeep': 'géré par Shipkeep',
  'managed by the pg-lumen database': 'géré par la base pg-lumen',
  manual: 'manuel',
  'mean {value}': 'moyenne {value}',
  'median 71 s': 'médiane 71 s',
  'median {s} s': 'médiane {s} s',
  member: 'membre',
  'metrics sent · 1,284 series': 'métriques envoyées · 1 284 séries',
  'modified 3 months ago': 'modifié il y a 3 mois',
  'modified by Inès L. · 28/10': 'modifié par Inès L. · 28/10',
  'modified by Marc D. · 12/10': 'modifié par Marc D. · 12/10',
  'modified by Alex M. · 07/11': 'modifié par Alex M. · 07/11',
  never: 'jamais',
  'never deployed': 'jamais déployée',
  'never used': 'jamais utilisé',
  no: 'non',
  'no database': 'sans base',
  'no environment yet': 'aucun environnement',
  'no failover policy': 'pas de politique de bascule',
  'no record': 'aucun enregistrement',
  'no server running it': "aucun serveur qui l'exécute",
  'no server runs it yet': "aucun serveur ne l'exécute encore",
  'node_exporter and persistent journald': 'node_exporter et journald persistant',
  none: 'aucun',
  'not backed up': 'non sauvegardée',
  'not configured': 'non configuré',
  'not connected': 'non connecté',
  'shell connected': 'shell connecté',
  'not reported yet': 'pas encore signalé',
  'not set': 'non défini',
  'not supported by this agent': 'non prise en charge par cet agent',
  now: 'maintenant',
  'of 16 GiB': 'sur 16 Gio',
  'of 320 GiB · 66%': 'sur 320 Gio · 66 %',
  'of {total}': 'sur {total}',
  off: 'désactivé',
  on: 'activé',
  'on time': "à l'heure",
  'one copy per pull request': 'une copie par pull request',
  'one environment': 'un environnement',
  'one project': 'un projet',
  operator: 'opérateur',
  or: 'ou',
  'out {rate}': 'sortie {rate}',
  owner: 'propriétaire',
  'p95 latency': 'Latence p95',
  'p95 latency > 800 ms': 'Latence p95 > 800 ms',
  'partly a server running it': "en partie un serveur qui l'exécute",
  'personal · all': 'personnel · tout',
  'pg pool 18/20 · wait 40 ms': 'pg pool 18/20 · attente 40 ms',
  'pg pool at 20': 'Pool pg à 20',
  'pg pool saturated 20/20, wait 4.1 s': 'pool pg saturé 20/20, attente 4,1 s',
  'pg pool saturated 20/20, waiting 4.1 s': 'pool pg saturé 20/20, attente 4,1 s',
  'placement: srv-par-1, srv-fra-2, srv-ams-3': 'placement : srv-par-1, srv-fra-2, srv-ams-3',
  'placement: srv-par-1, srv-fra-2, srv-ams-3 (spread)':
    'placement : srv-par-1, srv-fra-2, srv-ams-3 (spread)',
  'previous version 9c41e07 drained then stopped · live':
    'ancienne version 9c41e07 drainée puis arrêtée · en ligne',
  'previous version drained': 'ancienne version drainée',
  'previous version drained then stopped · live':
    'ancienne version drainée puis arrêtée · en ligne',
  'private address': 'adresse privée',
  'production · protected': 'production · protégé',
  protected: 'protégé',
  'protected · 2 approvers': 'protégé · 2 approbateurs',
  'protected · admins deploy and set secrets':
    'protégé · les admins déploient et gèrent les secrets',
  public: 'public',
  'published 2 d ago': 'publiée il y a 2 j',
  queued: 'en file',
  read: 'lecture',
  ready: 'prêt',
  refused: 'refusé',
  'refused · lease superseded': 'refusé · bail remplacé',
  'registry certificate not trusted': 'certificat du registre non reconnu',
  'registry refused the pull': 'le registre a refusé le pull',
  'registry unreachable': 'registre injoignable',
  releasing: 'release',
  removed: 'retiré',
  'renews in': 'renouvelé dans',
  restore: 'restauration',
  'restore from backup': 'restauration depuis sauvegarde',
  'restored ok': 'restaurée ok',
  'retry SMTP 1/3 · reminder-8781': 'retry SMTP 1/3 · relance-8781',
  revoked: 'révoqué',
  rollback: 'rollback',
  'rolled back': 'retour arrière',
  rotation: 'rotation',
  'rule “p95 > 800 ms” triggered · Slack #ops': 'règle « p95 > 800 ms » déclenchée · Slack #ops',
  running: 'en marche',
  'runs the release command': 'exécute la commande de release',
  'alex@atelier-nord.example · owner of Atelier Nord':
    "alex@atelier-nord.example · propriétaire d'Atelier Nord",
  'saved · 00:42': 'enregistrée · 00:42',
  scheduling: 'placement',
  'service token': 'jeton de service',
  'shipkeep.yml validated against schema v1': 'shipkeep.yml validé contre le schéma v1',
  'signed webhook verified': 'webhook signé vérifié',
  'signed webhooks': 'webhooks signés',
  'slow query SELECT … FROM lignes 1.9 s': 'requête lente SELECT … FROM lignes 1,9 s',
  'srv-fra-4 no heartbeat for 18 s': 'srv-fra-4 sans heartbeat depuis 18 s',
  'stable channel': 'canal stable',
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
  'to confirm.': 'pour confirmer.',
  'today 01:00 · 84 MiB': "aujourd'hui 01:00 · 84 Mio",
  'today 02:00': "aujourd'hui 02:00",
  'today 03:00': "aujourd'hui 03:00",
  'token expires in 12 d': 'jeton expire dans 12 j',
  'token · atelier-nord project': 'jeton · projet atelier-nord',
  triggered: 'déclenchée',
  undone: 'défait',
  unhealthy: 'défaillant',
  'unknown error': 'erreur inconnue',
  'up to date': 'à jour',
  'used 4 min ago': 'utilisé il y a 4 min',
  'used yesterday': 'utilisé hier',
  'used {date}': 'utilisé le {date}',
  user: 'utilisateur',
  'v0.1.0 available · backup before upgrade': 'v0.1.0 disponible · sauvegarde avant mise à jour',
  valid: 'valide',
  'valid certificates': 'certificats valides',
  'version {n}': 'version {n}',
  viewer: 'lecture',
  webhook: 'webhook',
  'webhook push verified · shipkeep.yml validated': 'webhook push vérifié · shipkeep.yml validé',
  'whole organization': "toute l'organisation",
  'with a build': 'avec un build',
  'worker-mails: deployment failed': 'worker-mails : déploiement en échec',
  yes: 'oui',
  yesterday: 'hier',
  'yesterday 02:00': 'hier 02:00',
  'yesterday 03:00': 'hier 03:00',
  'you@company.com': 'vous@entreprise.fr',
  '{date} · version {n}': '{date} · version {n}',
  '{live} live · {failed} failed · {cancelled} cancelled':
    '{live} en ligne · {failed} échecs · {cancelled} annulés',
  '{name} down': '{name} hors service',
  '{name} no heartbeat for {s} s': '{name} sans heartbeat depuis {s} s',
  '{name} stops working immediately.': '{name} cesse de fonctionner immédiatement.',
  '{name} suspect': '{name} suspect',
  '{name} will stop working immediately after revocation.':
    '{name} cessera de fonctionner dès sa révocation.',
  '{name}: deployment failed': '{name} : déploiement en échec',
  '{n} / 8 active': '{n} / 8 actives',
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
  '{n} member. Add people, change roles and see project roles under Members & access.':
    '{n} membre. Ajoutez des personnes, changez les rôles et voyez les rôles par projet dans Membres et accès.',
  '{n} members. Add people, change roles and see project roles under Members & access.':
    '{n} membres. Ajoutez des personnes, changez les rôles et voyez les rôles par projet dans Membres et accès.',
  '{n} recovery code remaining. Each code can be used once.':
    "{n} code de récupération restant. Chaque code ne sert qu'une fois.",
  '{n} recovery codes remaining. Each code can be used once.':
    "{n} codes de récupération restants. Chaque code ne sert qu'une fois.",
  '{n} servers enrolled, {ready} ready.': '{n} serveurs inscrits, {ready} prêts.',
  '{n} suspect': '{n} suspect',
  '{applications} in {environments}': '{applications} dans {environments}',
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
  '· 14 days': '· 14 jours',
  '“grafana-with-postgresql” template from the Coolify catalog (Apache-2.0).':
    'Modèle « grafana-with-postgresql » du catalogue Coolify (Apache-2.0).',
  '− Current version · + Your draft': '− Version actuelle · + Votre brouillon',
  '✓ 0041_vat_rounding         applied': '✓ 0041_vat_rounding         appliquée',
  '✓ 0042_invoice_pdf_export   applied': '✓ 0042_invoice_pdf_export   appliquée',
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
  'Replicas placed on this server, as its agent last reported them.':
    'Les répliques placées sur ce serveur, telles que son agent les a signalées en dernier.',
  'No replica runs on this server.': 'Aucune réplique ne tourne sur ce serveur.',
  'Only the first 200 replicas are listed.': 'Seules les 200 premières répliques sont listées.',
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
  'No label': 'Aucune étiquette',
  'None declared': 'Aucune déclarée',
  'suspect after 15 s without one': 'suspect après 15 s sans signal',
  'of {total} · {percent} %': 'sur {total} · {percent} %',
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
  'Public or private repositories, through the organization’s GitHub App and its signed pushes.':
    'Dépôts publics ou privés, via l’App GitHub de l’organisation et ses pushs signés.',
  'A private GitHub App of this organization: it sends signed pushes and reads only the repositories you install it on.':
    'Une App GitHub privée de cette organisation : elle envoie des pushs signés et ne lit que les dépôts sur lesquels vous l’installez.',
  'The GitHub integration could not be read.': 'L’intégration GitHub n’a pas pu être lue.',
  Connected: 'Connectée',
  'On the GitHub account {owner}': 'Sur le compte GitHub {owner}',
  'Install on repositories': 'Installer sur des dépôts',
  'Open on GitHub': 'Ouvrir sur GitHub',
  Repositories: 'Dépôts',
  'GitHub could not be reached. Try again in a moment.':
    'GitHub n’a pas pu être joint. Réessayez dans un instant.',
  'GitHub did not answer for {n} installation(s), removed or suspended there.':
    'GitHub n’a pas répondu pour {n} installation(s), retirée(s) ou suspendue(s) là-bas.',
  'default branch {branch}': 'branche par défaut {branch}',
  private: 'privé',
  'Only the first 500 repositories are listed.': 'Seuls les 500 premiers dépôts sont listés.',
  'No repository yet: install the App on the repositories Shipkeep may deploy from.':
    'Aucun dépôt pour l’instant : installez l’App sur les dépôts depuis lesquels Shipkeep peut déployer.',
  'Reading the repositories…': 'Lecture des dépôts…',
  'GitHub App': 'App GitHub',
  'GitHub creates it in about a minute, then you choose the repositories it may read.':
    'GitHub la crée en une minute environ, puis vous choisissez les dépôts qu’elle peut lire.',
  'Where GitHub creates the App': 'Où GitHub crée l’App',
  'My GitHub account': 'Mon compte GitHub',
  'A GitHub organization': 'Une organisation GitHub',
  'GitHub organization': 'Organisation GitHub',
  'Opening GitHub…': 'Ouverture de GitHub…',
  'Create the GitHub App': 'Créer l’App GitHub',
  'An owner of the organization creates it.': 'Un propriétaire de l’organisation la crée.',
  'GitLab, Gitea and Bitbucket are planned.': 'GitLab, Gitea et Bitbucket sont prévus.',
  'Connecting the App GitHub created…': 'Connexion de l’App créée par GitHub…',
  'This link expired or was already used. Start again from the integrations.':
    'Ce lien a expiré ou a déjà servi. Recommencez depuis les intégrations.',
  'GitHub created the App, but Shipkeep could not keep it. Delete it on GitHub, then start again.':
    'GitHub a créé l’App, mais Shipkeep n’a pas pu la conserver. Supprimez-la sur GitHub, puis recommencez.',
  'Open the App on GitHub': 'Ouvrir l’App sur GitHub',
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
  'Railpack and Nixpacks builds are not supported yet: build with a Dockerfile (build.type: dockerfile), or set build.type to image in shipkeep.yml.':
    'Les builds Railpack et Nixpacks ne sont pas encore pris en charge : construisez avec un Dockerfile (build.type: dockerfile), ou indiquez build.type: image dans shipkeep.yml.',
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
  '⋯ {count} unchanged lines': '⋯ {count} lignes inchangées',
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
  'Its projects, applications, secrets, images, logs, metrics and audit log are erased with it. Type its slug to confirm:':
    'Ses projets, applications, secrets, images, logs, métriques et journal d’audit sont effacés avec elle. Saisissez son slug pour confirmer :',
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
};
