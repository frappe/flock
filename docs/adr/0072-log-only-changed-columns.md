# Log only the columns that change

Transcript audio waits in MariaDB until it is transcribed. The binary log that backups replay kept five copies of it: the insert statement as text, the inserted row, the row before and after its transcript was written, and the row when it was deleted. Those copies stay on the host for a week, and again in the encrypted archive and wherever `FLOCK_BACKUP_UPLOAD_CMD` sends it.

`binlog-row-image=MINIMAL` and `binlog-annotate-row-events=0` keep one copy. Storing, transcribing and deleting 30 minutes of speech:

| Setting | Binary log |
|---|---|
| Before | 35.9 MB |
| `MINIMAL` rows | 14.8 MB |
| `MINIMAL` rows, no statement text | 7.3 MB |

The audio itself is 7.2 MB. Replaying the smallest log into an empty server gave tables with the same checksums.

- **Tables need a primary key**: without one MariaDB logs whole rows, as before. Every Flock table has one. Four of Frappe's own do not, and none of them holds audio.
- **Reading the log by hand**: it no longer shows the statement behind each change, or the old value of a column.
- **Pilot**: a Control installed with Pilot uses the bench's MariaDB, whose settings are not ours to change.
