CREATE TABLE `recovery_keys` (
	`user_id` text PRIMARY KEY NOT NULL,
	`auth_key_hash` text NOT NULL,
	`private_key` text NOT NULL,
	`nonce` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
