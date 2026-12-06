export function previousActivationKey(storage: Pick<Storage, 'getItem'>, assignmentId: string): string | null {
	const storageKey = `mcp.activation.${encodeURIComponent(assignmentId)}`;
	const existing = storage.getItem(storageKey);
	if (existing !== null) {
		if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(existing)) {
			throw new Error('Stored proposal key is invalid; do not retry until it is resolved.');
		}
		return existing;
	}
	return null;
}

export function activationKey(storage: Pick<Storage, 'getItem' | 'setItem'>, assignmentId: string, newId: () => string): string {
	const existing = previousActivationKey(storage, assignmentId);
	if (existing) return existing;
	const storageKey = `mcp.activation.${encodeURIComponent(assignmentId)}`;
	const key = newId();
	storage.setItem(storageKey, key);
	if (storage.getItem(storageKey) !== key) throw new Error('Unable to persist the proposal retry key');
	return key;
}
