#include "cache.h"
#include "protocol.h"

#define LINKS 24
#define HEAP_MARGIN 4096

typedef struct {
  StepImage *img;
  uint32_t stamp;
} Slot;

typedef struct {
  int32_t from, to;
  int8_t dir;
} Link;

static Slot s_slots[CACHE_SLOTS];
static Link s_links[LINKS];
static int s_link_next;
static uint32_t s_clock;
static int32_t s_pinned = LOC_NONE;

void cache_init(void) {
  memset(s_slots, 0, sizeof(s_slots));
  for (int i = 0; i < LINKS; i++) {
    s_links[i].from = LOC_NONE;
  }
}

void cache_clear(void) {
  for (int i = 0; i < CACHE_SLOTS; i++) {
    step_image_destroy(s_slots[i].img);
    s_slots[i].img = NULL;
  }
  for (int i = 0; i < LINKS; i++) {
    s_links[i].from = LOC_NONE;
  }
  s_pinned = LOC_NONE;
}

static void add_link(int32_t from, int dir, int32_t to) {
  if (from == LOC_NONE || dir == 0 || from == to) {
    return;
  }
  for (int i = 0; i < LINKS; i++) {
    if (s_links[i].from == from && s_links[i].dir == dir) {
      s_links[i].to = to;
      return;
    }
  }
  s_links[s_link_next] = (Link){.from = from, .to = to, .dir = dir};
  s_link_next = (s_link_next + 1) % LINKS;
}

int32_t cache_link(int32_t loc, int dir) {
  for (int i = 0; i < LINKS; i++) {
    if (s_links[i].from == loc && s_links[i].dir == dir) {
      return s_links[i].to;
    }
  }
  return LOC_NONE;
}

StepImage *cache_get(int32_t loc) {
  for (int i = 0; i < CACHE_SLOTS; i++) {
    if (s_slots[i].img && s_slots[i].img->loc == loc) {
      s_slots[i].stamp = ++s_clock;
      return s_slots[i].img;
    }
  }
  return NULL;
}

void cache_pin(int32_t loc) {
  s_pinned = loc;
}

bool cache_evict_one(void) {
  int victim = -1;
  for (int i = 0; i < CACHE_SLOTS; i++) {
    if (s_slots[i].img && s_slots[i].img->loc != s_pinned &&
        (victim < 0 || s_slots[i].stamp < s_slots[victim].stamp)) {
      victim = i;
    }
  }
  if (victim < 0) {
    return false;
  }
  step_image_destroy(s_slots[victim].img);
  s_slots[victim].img = NULL;
  return true;
}

void cache_make_room(size_t bytes) {
  while (heap_bytes_free() < bytes + HEAP_MARGIN && cache_evict_one()) {
  }
}

void cache_put(StepImage *img) {
  // Step links: following `dir` from `from` leads here, and back again.
  add_link(img->from, img->dir, img->loc);
  add_link(img->loc, -img->dir, img->from);
  int slot = -1;
  for (int i = 0; i < CACHE_SLOTS; i++) {
    if (s_slots[i].img && s_slots[i].img->loc == img->loc) {
      step_image_destroy(s_slots[i].img);
      s_slots[i].img = NULL;
      slot = i;
      break;
    }
  }
  if (slot < 0) {
    for (int i = 0; i < CACHE_SLOTS; i++) {
      if (!s_slots[i].img) {
        slot = i;
        break;
      }
    }
  }
  if (slot < 0) {
    cache_evict_one();
    for (int i = 0; i < CACHE_SLOTS; i++) {
      if (!s_slots[i].img) {
        slot = i;
        break;
      }
    }
  }
  if (slot < 0) {
    step_image_destroy(img);
    return;
  }
  s_slots[slot].img = img;
  s_slots[slot].stamp = ++s_clock;
}
