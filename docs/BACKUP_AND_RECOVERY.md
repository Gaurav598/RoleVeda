# Backup, Verify & Recovery

Implemented in `lib/unified-backup.mjs` (covers all 5 canonical local domains: `knowledge-base`, `jobs`, `documents`, `applications`, `dashboard`).

## Commands
```powershell
# Create SHA-256 verified backup under data/backups/
node lib/unified-backup.mjs create

# Verify checksums and path-safety rules without writing anything
node lib/unified-backup.mjs verify "data\backups\<backup-folder>"

# Restore into an isolated target directory (verifies ALL checksums first!)
node lib/unified-backup.mjs restore "data\backups\<backup-folder>" "D:\RoleVeda-restored-data"
```

## Explicitly Excluded from Backups (Security Policy)
- `browser-profile/` (cookies & browser session state)
- `tmp-imports/`, `cache/`, `node_modules/`, `.git/`, `backups/`
- `.env`, `.env.*`, `.career-ops.env`, `.capture-token`
- `*.pem`, `*.key`, `*.pfx`, `*.p12`, `*.lock`, `*.tmp`, `*.part`, `*.tick`, `*.sqlite-wal`, `*.sqlite-shm`, `*.log`
- Symlinks / junctions (refused on both backup and restore)

Both `backup.mjs` (`CO-MED-15` hardened) and `lib/unified-backup.mjs` reject overwriting source-code directories or escaping the target data root.

> **Note:** Both native Windows (`D:\RoleVeda\data\`) and Docker (`roleveda-data` volume mounted at `/app/data`) write the exact same file & SQLite database format. Native mode persists permanently across restarts and reboots.
