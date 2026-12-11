import { monotonicFactory } from 'ulid';

// Monotonic so ids made within one millisecond still sort in creation order (pagination relies on it).
export const newId: () => string = monotonicFactory();
