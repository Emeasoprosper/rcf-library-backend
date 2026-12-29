# Notes for AI assistants

This project runs on TWO Render accounts that share one database. The website's server address is set in `student-dashboard/backend.config.js` and `student-dashboard/vercel.json`. Before any hosting work, or when the owner says "switch", read `../HOSTING-NOTES.md` (in the folder above this repo) and follow its checklist. A copy of the essentials:

- CURRENT library server (account C): https://rcf-library-backend-8zsw.onrender.com
- CURRENT Bro Paul (account D): https://rcf-whatsapp-bot-3ch4.onrender.com
- Older accounts A and B are out of free hours; see `../HOSTING-NOTES.md`.
- One free account can keep only ONE service awake all month (750 hours). Keep the library server on one account and Bro Paul on the other.
- Never run two Bro Pauls at once (they share one WhatsApp login).
- Never put keys or passwords in files, commits or chats.

Features, SQL files, testing tips and how the owner likes to work are in `../PROJECT-NOTES.md`. Read it first, and add to it when you finish a feature.
