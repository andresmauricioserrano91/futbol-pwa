# Análisis de fútbol (PWA)

PWA instalable con tablas, xG, partidos, ficha de equipo, comparador, predicciones y agente de IA.

- Backend: Supabase (proyecto `futbol-predicciones`): base de datos, funciones `ingest` (datos de FotMob + modelo Poisson/xG, cada 3 h y cada 3 min con partidos en vivo) y `agent` (Gemini + noticias de Google News, cada 30 min; chat).
- `data.json` es solo respaldo sin conexión.

## Publicar
Sube esta carpeta a GitHub → Settings → Pages → rama `main`, carpeta raíz. Abre la URL en el celular → "Instalar app".
