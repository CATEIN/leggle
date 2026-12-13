#include "recents.h"
#include "protocol.h"

#define KEY_VERSION 1
#define KEY_COUNT 2
#define KEY_FIRST 10
#define VERSION 1

_Static_assert(sizeof(Recent) <= PERSIST_DATA_MAX_LENGTH, "Recent must fit one persist key");

static Recent s_recents[RECENT_MAX];
static int s_count;

static void save(void) {
  persist_write_int(KEY_VERSION, VERSION);
  persist_write_int(KEY_COUNT, s_count);
  for (int i = 0; i < s_count; i++) {
    persist_write_data(KEY_FIRST + i, &s_recents[i], sizeof(Recent));
  }
}

void recents_load(void) {
  s_count = 0;
  if (persist_read_int(KEY_VERSION) != VERSION) {
    return;
  }
  int n = persist_read_int(KEY_COUNT);
  for (int i = 0; i < n && i < RECENT_MAX; i++) {
    if (persist_read_data(KEY_FIRST + i, &s_recents[s_count], sizeof(Recent)) == (int)sizeof(Recent)) {
      s_recents[s_count].set[sizeof(s_recents[0].set) - 1] = 0;
      s_recents[s_count].name[sizeof(s_recents[0].name) - 1] = 0;
      s_recents[s_count].label[sizeof(s_recents[0].label) - 1] = 0;
      s_count++;
    }
  }
}

int recents_count(void) {
  return s_count;
}

const Recent *recents_get(int index) {
  return (index >= 0 && index < s_count) ? &s_recents[index] : NULL;
}

static int find(const char *set) {
  for (int i = 0; i < s_count; i++) {
    if (strcmp(s_recents[i].set, set) == 0) {
      return i;
    }
  }
  return -1;
}

const Recent *recents_find(const char *set) {
  int i = find(set);
  return i >= 0 ? &s_recents[i] : NULL;
}

void recents_touch(const char *set, const char *name, int booklets) {
  int i = find(set);
  Recent r;
  if (i >= 0) {
    r = s_recents[i];
    memmove(&s_recents[1], &s_recents[0], sizeof(Recent) * i);
  } else {
    memset(&r, 0, sizeof(r));
    r.loc = LOC_NONE;
    strncpy(r.set, set, sizeof(r.set) - 1);
    if (s_count < RECENT_MAX) {
      s_count++;
    }
    memmove(&s_recents[1], &s_recents[0], sizeof(Recent) * (s_count - 1));
  }
  if (name && name[0]) {
    strncpy(r.name, name, sizeof(r.name) - 1);
    r.name[sizeof(r.name) - 1] = 0;
  }
  if (booklets > 0) {
    r.booklets = booklets;
  }
  s_recents[0] = r;
  save();
}

void recents_set_progress(const char *set, int32_t loc, const char *label) {
  int i = find(set);
  if (i < 0) {
    return;
  }
  s_recents[i].loc = loc;
  strncpy(s_recents[i].label, label ? label : "", sizeof(s_recents[i].label) - 1);
  persist_write_data(KEY_FIRST + i, &s_recents[i], sizeof(Recent));
}

void recents_remove(const char *set) {
  int i = find(set);
  if (i < 0) {
    return;
  }
  memmove(&s_recents[i], &s_recents[i + 1], sizeof(Recent) * (s_count - i - 1));
  s_count--;
  persist_delete(KEY_FIRST + s_count);
  save();
}
