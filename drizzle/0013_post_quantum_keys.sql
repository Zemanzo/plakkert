ALTER TABLE `note_versions` ADD `key_generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `notes` ADD `key_generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `notes` ADD `key_exposed` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `user` ADD `legacy_public_key` text;--> statement-breakpoint
ALTER TABLE `user_notes` ADD `tags_key_generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Every note so far had its key sealed with X25519 alone, which a quantum computer could break, so
-- its owner's app rotates it.
UPDATE `notes` SET `key_exposed` = true;
