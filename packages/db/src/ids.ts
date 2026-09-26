import { uuidv7 } from 'uuidv7';

/** New primary key. UUIDv7 is time-ordered, so inserts stay index-friendly (docs/05-DATA-MODEL.md). */
export const newId = (): string => uuidv7();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (value: string): boolean => UUID_RE.test(value);
