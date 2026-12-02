# 🐋 Whale Sighting Tracker

A full-stack web app where users report whale sightings on an interactive world map.

**Live demo:** https://whale-sighting-tracker.onrender.com/

> Hosted on Render's free plan: the first visit after a quiet period can take about a minute to wake the server, and demo data resets when it restarts.

## Features
- Interactive Leaflet map (OpenStreetMap) with marker clustering and clickable popups
- User accounts: sign up, log in, log out; users can delete only their own sightings
- Report a sighting: species, notes, coordinates (type them, click the map, or "Use my location")
- Photo upload (resized in the browser, validated and stored on the server)
- Filter by species, free-text search and date range
- Stats dashboard: totals, sightings by species and per month, top contributors

## Tech stack
| Layer | Tools |
|---|---|
| Frontend | HTML, Tailwind CSS (CDN), vanilla JavaScript, Leaflet, Chart.js |
| Backend | Node.js, Express |
| Database | SQLite (Node's built-in `node:sqlite`) |
| Auth & security | bcrypt password hashing, JWT in an httpOnly cookie, helmet, rate limiting, server-side validation |

## Architecture
```mermaid
flowchart LR
  B["Browser<br/>HTML + Tailwind + Leaflet + Chart.js"] -->|"fetch /api/*"| S[Express server]
  S --> D[("SQLite database")]
  S --> U["uploads/ (JPEG files)"]
  B -->|map tiles| O[OpenStreetMap]
```

## Database
```mermaid
erDiagram
  USERS ||--o{ SIGHTINGS : reports
  USERS {
    int id PK
    text username UK
    text password_hash
    text created_at
  }
  SIGHTINGS {
    int id PK
    int user_id FK
    text species
    real lat
    real lng
    text notes
    text timestamp
    text photo
  }
```

## API
| Method | Route | Auth | Purpose |
|---|---|---|---|
| POST | `/api/register` | – | Create account |
| POST | `/api/login` | – | Log in |
| POST | `/api/logout` | – | Log out |
| GET | `/api/me` | yes | Current user |
| GET | `/api/sightings` | – | List sightings |
| POST | `/api/sightings` | yes | Add a sighting (optional JPEG photo) |
| DELETE | `/api/sightings/:id` | owner | Delete own sighting |
| GET | `/api/stats` | – | Dashboard numbers |
| GET | `/healthz` | – | Health check |

## Run locally
Requires Node.js 22.13 or newer.
```bash
npm install
npm start
# open http://localhost:3000
```

## Environment variables
| Name | Purpose |
|---|---|
| `PORT` | Server port (default 3000) |
| `NODE_ENV` | Set to `production` when hosting (secure cookies, proxy trust) |
| `JWT_SECRET` | Required in production: long random string for signing logins |
| `DATA_DIR` | Optional: folder for the database and uploads (use a persistent disk) |

## Deploy on Render
1. Push this repo to GitHub.
2. On render.com: **New → Blueprint**, select the repo (it reads `render.yaml`), and apply.
3. Wait for the build, then open the URL Render gives you.

Note: on Render's free plan the disk is temporary and the service sleeps after inactivity,
so data resets when it restarts. For permanent data use a paid disk (set `DATA_DIR` to its mount path)
or move the database to a hosted PostgreSQL service.

## Security notes
- Passwords are hashed with bcrypt and never stored in plain text
- Login uses a signed JWT in an httpOnly, SameSite cookie (Secure in production)
- Rate limiting on all API routes, stricter on login and sign-up
- Input validated on the server (species list, coordinate ranges, text length, JPEG signature and size)
- Uploaded photos are re-encoded in the browser, which strips EXIF/GPS data

## Ideas for future work
Real-time updates, automated tests with CI, PostgreSQL, admin moderation, species data from iNaturalist.
