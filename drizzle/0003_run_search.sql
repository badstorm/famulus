-- Full-text search over the runs (title, prompt, answer) for the agent's search_history tool, kept by triggers.
CREATE VIRTUAL TABLE `runs_fts` USING fts5(title, prompt, answer, content='runs', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
--> statement-breakpoint
CREATE TRIGGER `runs_fts_insert` AFTER INSERT ON `runs` BEGIN
  INSERT INTO runs_fts(rowid, title, prompt, answer) VALUES (new.id, new.title, new.prompt, new.answer);
END;
--> statement-breakpoint
CREATE TRIGGER `runs_fts_delete` AFTER DELETE ON `runs` BEGIN
  INSERT INTO runs_fts(runs_fts, rowid, title, prompt, answer) VALUES ('delete', old.id, old.title, old.prompt, old.answer);
END;
--> statement-breakpoint
CREATE TRIGGER `runs_fts_update` AFTER UPDATE OF title, prompt, answer ON `runs` BEGIN
  INSERT INTO runs_fts(runs_fts, rowid, title, prompt, answer) VALUES ('delete', old.id, old.title, old.prompt, old.answer);
  INSERT INTO runs_fts(rowid, title, prompt, answer) VALUES (new.id, new.title, new.prompt, new.answer);
END;
--> statement-breakpoint
INSERT INTO runs_fts(runs_fts) VALUES ('rebuild');
