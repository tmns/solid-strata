/**
 * module-level cache construction and context plumbing.
 *
 * the cache MUST be built outside the per-owner/per-hydration reactive
 * ownership tree: constructing it inside a hydrating component changes the
 * hydration id walk and breaks hydration for the whole app. build once at
 * module scope (or in a module keyed by deployment), pass the owner id at
 * session resolution, and provide through context only as a read handle.
 */
import { createContext, useContext, type ParentProps } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { DataCache } from './store'

export function createCacheContext() {
  const CacheContext = createContext<DataCache>()
  function CacheProvider(props: ParentProps<{ cache: DataCache }>): JSX.Element {
    return <CacheContext value={props.cache}>{props.children}</CacheContext>
  }
  function useCache(): DataCache {
    const cache = useContext(CacheContext)
    if (!cache) throw new Error('solid-strata: useCache requires a CacheProvider above it')
    return cache
  }
  return { CacheProvider, useCache, CacheContext }
}
