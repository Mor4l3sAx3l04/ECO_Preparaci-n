# IPN Estudio con Gemini

Aplicacion de estudio para el examen IPN. El contenido de teoria, ejercicios, examenes, flashcards y planes se genera con Gemini desde un servidor Node.js.

## Ejecutar localmente

1. Crea o revisa el archivo `.env`:

```env
GEMINI_API_KEY=tu_api_key_de_gemini
GEMINI_MODEL=gemini-2.0-flash
PORT=3000
GEMINI_CACHE_TTL_SECONDS=604800
```

2. Inicia el servidor:

```bash
npm start
```

Si no tienes `npm` instalado en Windows, tambien puedes ejecutar directamente:

```bash
node server.js
```

En Windows tambien puedes usar:

```powershell
.\start-local.ps1
```

O doble clic en `start-local.bat`.

3. Abre:

```text
http://localhost:3000
```

No uses Live Server para probar Gemini, porque Live Server no ejecuta el backend `/api/gemini`.

## Subir a Render

1. Sube este proyecto a GitHub.
2. En Render crea un `New Web Service`.
3. Conecta el repositorio.
4. Usa:
   - Build Command: `npm install` (no instala dependencias, solo prepara el proyecto)
   - Start Command: `npm start`
5. Agrega las variables de entorno:
   - `GEMINI_API_KEY`
   - `GEMINI_MODEL=gemini-2.0-flash`

Render asigna `PORT` automaticamente.

## Modo economico

Para cuidar cuota gratuita, la app usa:

- Simulacro: 12 preguntas
- Examen por materia: 8 preguntas
- Quiz rapido: 5 preguntas
- Ejercicios por tema: 4 preguntas
- Flashcards: 4 tarjetas

Tambien guarda cache por 7 dias en el servidor (`.cache/gemini-cache.json`) y en el navegador. Repetir el mismo tema o simulacro no vuelve a consumir tokens mientras el cache siga vigente.
