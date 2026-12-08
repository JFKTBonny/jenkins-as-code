# Jenkins Backup and Restore

## 1. Purpose

This document describes how Jenkins data is backed up and restored using
the project automation scripts.

## 2. Persistent Data

Jenkins data is stored in the Docker volume:

`jcasc_jenkins_home`

The volume contains Jenkins configuration, jobs, users, plugins,
credentials, secrets, and other runtime data.

## 3. Backup Strategy

Backups are stored outside the project directory:

`~/BACKUPS`

Execute a backup:

```bash
./scripts/backup.sh
```

Backup files use the naming convention:

`JCasC_backup_<timestamp>.tar.gz`

The backup script stops Jenkins when necessary to obtain a consistent
snapshot, creates the archive, verifies its integrity, applies retention,
and restarts Jenkins if it was previously running.

## 4. Verify a Backup

List available backups:

```bash
ls -lh ~/BACKUPS/
```

Verify archive integrity:

```bash
tar -tzf ~/BACKUPS/JCasC_backup_<timestamp>.tar.gz >/dev/null
echo "Exit code: $?"
```

An exit code of zero indicates that the archive can be read successfully.

Inspect archive contents:

```bash
tar -tzf ~/BACKUPS/JCasC_backup_<timestamp>.tar.gz | less
```

## 5. Restore Jenkins

Restore requires the path to a valid backup archive:

```bash
./scripts/restore.sh ~/BACKUPS/JCasC_backup_<timestamp>.tar.gz
```

The restore procedure:

1. Validates the selected backup.
2. Checks that the Jenkins Docker volume exists.
3. Detects whether Jenkins is running.
4. Stops Jenkins if it was running.
5. Creates a pre-restore safety backup.
6. Restores the selected archive into the Jenkins volume.
7. Restarts Jenkins if it was running before restoration.
8. Checks HTTP readiness.

## 6. Pre-Restore Safety Backup

Before replacing Jenkins data, the restore script creates a snapshot
of the current volume.

Naming convention:

`JCasC_pre_restore_<timestamp>.tar.gz`

This archive represents the Jenkins state immediately before restoration.

It provides a recovery point if the selected historical backup causes
unexpected problems.

The current script preserves this archive for manual recovery. It does
not automatically roll back every possible Jenkins startup failure.

## 7. Recovery Considerations

If restoration introduces problems:

- Keep Jenkins stopped if its restored state is unsafe.
- Preserve the pre-restore archive.
- Investigate the failure before attempting another restoration.
- Use the safety archive to recover the previous state when required.

## 8. Security

Backup archives contain sensitive Jenkins data, including credentials
and encryption-related files.

The scripts protect them automatically:

- `~/BACKUPS` is set to mode `700`.
- Archives are created with mode `600` and owned by the user who ran
  the script (the helper container runs as root, so ownership is handed
  back explicitly).

Archives made before this change may be owned by root and readable by
everyone. Fix them once:

```bash
sudo chown "$USER:$USER" ~/BACKUPS/*.tar.gz
chmod 600 ~/BACKUPS/*.tar.gz
```

Keep backups outside Git and never publish them to a public repository.

## 9. Recovery Test Results

On 2026-11-29, the following restore test succeeded:

- Original backup archive integrity verified.
- Pre-restore safety backup created.
- Jenkins data restored successfully.
- Jenkins restarted successfully.
- HTTP readiness check passed.
- Administrator and developer authentication verified.
- Authorization levels preserved.
- All four Docker agent test jobs succeeded after restoration.
