/**
 * Structural boundary with the DSH host.
 *
 * These interfaces intentionally describe only the small surface this plugin
 * uses. Keeping them here (instead of importing the host's large peer graph)
 * lets the plugin stay installable on its own; every method mirrors the DSH
 * 0.3.0-rc.3 contracts. Inbox targets are the canonical hyphenated DSH values.
 */
export {};
