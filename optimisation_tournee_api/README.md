# Optimisation Tournee API

Le chatbot local Ollama est documente dans [CHATBOT.md](CHATBOT.md).

Toutes les commandes ci-dessous s'executent depuis ce dossier
(`optimisation_tournee_api/`, a la racine du repo).

## Commandes utiles

### 1. Installer les dependances Python

```powershell
python -m pip install -r requirements.txt
```

### 2. Installer OR-Tools seulement

```powershell
python -m pip install ortools==9.10.4067
```

### 3. Installer les dependances Node.js

```powershell
npm install
```

### 4. Configurer l'environnement

```powershell
copy .env.example .env
# puis editer .env (DB_HOST/DB_USER/DB_PASS/DB_NAME, CORS_ORIGIN en prod, etc.)
```

### 5. Lancer l'API Python IA / OR-Tools

```powershell
python api_ia.py
```

L'API Python tourne sur `http://127.0.0.1:5001`.

### 6. Lancer le serveur Node.js

```powershell
node server.js
```

Le serveur Node tourne sur `http://127.0.0.1:5000`.

### 7. Verifier rapidement que OR-Tools est bien installe

```powershell
python -c "import ortools; print(ortools.__version__)"
```

### 8. Ordre de demarrage conseille

Terminal 1 :

```powershell
python api_ia.py
```

Terminal 2 :

```powershell
node server.js
```

## Exploitation (process manager + healthchecks)

### Docker local

Depuis la racine du projet : `docker compose up --build`.
L'image Node contient aussi Python et les dependances d'entrainement.
Les services Node et Flask montent le meme dossier `optimisation_tournee_api`
dans `/app` : les candidats, archives et modeles promus restent sur l'hote,
et le rechargement Flask lit les fichiers promus par Node. Ce montage est
destine au developpement local. Le volume `api_node_modules` conserve les
dependances Linux sans utiliser les modules Windows de l'hote.
Apres une modification du lockfile, actualiser ce volume avec
`docker compose run --rm api npm ci --omit=dev`.

Lancer les deux services a la main n'est pas fiable : rien ne les relance en cas
de crash. En dev comme en prod, utiliser un gestionnaire de process.

### Healthchecks

| Service | Liveness | Readiness |
| --- | --- | --- |
| API Node (5000) | `GET /health` | `GET /health/ready` (ping MySQL + etat API IA) |
| API IA (5001) | `GET /health` | `GET /health/ready` (modeles charges) |

`GET /health/ready` renvoie `503` si la dependance critique est KO (utilisable
par un load balancer ou une sonde).

Script tout-en-un : `sh deploy/healthcheck.sh` (code retour 0 = OK).

### Option A - PM2 (Windows + Linux)

```powershell
npm install                       # installe pm2 (devDependency)
npx pm2 start ecosystem.config.cjs
npx pm2 status
npx pm2 logs
npx pm2 reload all                # reload sans downtime
npx pm2 save                      # fige la liste
npx pm2 startup                   # demarrage au boot (Linux)
```

PM2 relance automatiquement un process qui crash, le redemarre en cas de fuite
memoire (`max_memory_restart`) et centralise les logs dans `logs/`.

### Option B - systemd (prod Linux)

Fichiers dans `deploy/` :

```bash
sudo cp deploy/nomadis-ai.service deploy/nomadis-api.service /etc/systemd/system/
# adapter User / WorkingDirectory / chemins node & python
sudo systemctl daemon-reload
sudo systemctl enable --now nomadis-ai nomadis-api
journalctl -u nomadis-api -f
```

`Restart=always` relance les services en cas de crash ; l'arret propre
(SIGTERM) est gere par le serveur (fermeture du pool MySQL, delai de grace 10s).

