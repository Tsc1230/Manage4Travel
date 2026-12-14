import type { Place } from './src/model'

export function localSearch(query: string): { matches: Place[]; exact: boolean }
