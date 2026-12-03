# Despliegue en el VPS (compras.hswaretecnologia.com)

App en Docker Compose (contenedores `proceso_compra_app` y `proceso_compra_db`), publicada solo en `127.0.0.1:3019`. Nginx del host hace de proxy y Certbot pone el HTTPS.

## 0. DNS
Registro **A** `compras` → IP del VPS. Comprobar desde el VPS:
```bash
dig +short compras.hswaretecnologia.com
curl -s ifconfig.me    # debe ser la misma IP
```

## 1. Código y variables
```bash
cd ~   # o la carpeta donde están los demás proyectos
git clone https://github.com/wilmanProyect/proceso_compra.git
cd proceso_compra
cp .env.production.example .env
openssl rand -hex 32   # ejecutar 3 veces: DB_PASSWORD, SESSION_SECRET, JWT_SECRET
nano .env              # llenar DB_PASSWORD, SESSION_SECRET, JWT_SECRET, ADMIN_PASSWORD
chmod 600 .env
```
`COOKIE_SECURE=true` exige HTTPS: el login no funcionará por http hasta completar el paso 3.

## 2. Levantar los contenedores
```bash
docker compose up -d --build
docker compose ps                       # app "healthy", db "healthy"
docker compose logs -f app              # esperar "escuchando en el puerto 3000"
curl -I http://127.0.0.1:3019/login     # HTTP/1.1 200
```

## 3. Nginx + HTTPS
```bash
sudo cp deploy/nginx/compras.hswaretecnologia.com /etc/nginx/sites-available/
sudo ln -s /etc/nginx/sites-available/compras.hswaretecnologia.com /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d compras.hswaretecnologia.com --redirect
```
Entrar a https://compras.hswaretecnologia.com con `ADMIN_USER` / `ADMIN_PASSWORD` y cambiar la contraseña.

## Actualizar a una nueva versión
```bash
cd ~/proceso_compra
git pull
docker compose up -d --build     # las migraciones corren solas al arrancar
docker image prune -f            # borra imágenes viejas (el disco está al 92 %)
```

## Respaldo de la base
```bash
docker exec proceso_compra_db pg_dump -U proceso_compra proceso_compra | gzip > respaldo_$(date +%F).sql.gz
```
Restaurar en una base vacía:
```bash
gunzip -c respaldo.sql.gz | docker exec -i proceso_compra_db psql -U proceso_compra proceso_compra
```

## Ver la base desde tu PC (pgAdmin / DBeaver)
La base no publica puertos. Usar un túnel SSH a la IP interna del contenedor:
```bash
docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' proceso_compra_db
# en tu PC:
ssh -L 5433:<IP_DEL_CONTENEDOR>:5432 usuario@IP_DEL_VPS
# conectar pgAdmin a localhost:5433
```
