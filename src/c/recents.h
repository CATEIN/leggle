#pragma once
#include <pebble.h>

// Recently opened sets and the progress in each, kept in watch storage.

#define RECENT_MAX 6

typedef struct {
  char set[10];
  char name[30];
  int32_t loc;        // last viewed step (packed location) or LOC_NONE
  char label[16];     // its label, e.g. "Step 63"
  uint8_t booklets;
  uint8_t reserved[3];
} Recent;

void recents_load(void);
int recents_count(void);
const Recent *recents_get(int index);
const Recent *recents_find(const char *set);
// Moves the set to the front, creating it if needed.
void recents_touch(const char *set, const char *name, int booklets);
void recents_set_progress(const char *set, int32_t loc, const char *label);
void recents_remove(const char *set);
