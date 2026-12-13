#pragma once
#include <pebble.h>
#include "comm.h"

// Watch-side cache of received steps, so stepping back and forth (and
// steps prefetched ahead) display instantly. Holds as many images as memory
// allows (at most CACHE_SLOTS), evicting the least recently used. The image
// being shown is pinned and never evicted.

#define CACHE_SLOTS 8

void cache_init(void);
void cache_clear(void);
// Takes ownership of img. Also records the from/dir -> loc link.
void cache_put(StepImage *img);
StepImage *cache_get(int32_t loc);
// The location reached from `loc` in direction dir, if known; else LOC_NONE.
int32_t cache_link(int32_t loc, int dir);
void cache_pin(int32_t loc);
// Evicts unpinned images until `bytes` (plus a safety margin) are free.
void cache_make_room(size_t bytes);
// Frees the least recently used image (never the pinned one). False if none.
bool cache_evict_one(void);
