/* ttylog: a log of the bytes written to a terminal, with the time and the
 * size of the terminal at each write.  used by misc.ttyRecord */
#ifndef TTYLOG_H
#define TTYLOG_H

#include <stddef.h>
#include <stdint.h>

typedef struct TtyEntry {
  struct TtyEntry* next;
  double time;         /* ms since the epoch */
  uint16_t cols, rows; /* 0 when fd is no terminal */
  size_t len;
  uint8_t data[];
} TtyEntry;

typedef struct TtyLog {
  struct TtyLog* next;
  int fd;
  TtyEntry *head, **tail;
} TtyLog;

/* an empty log, not tapped: the size of the terminal is asked of fd */
void ttylog_init(TtyLog*, int fd);

/* starts the log of fd, ttylog_tap() of that fd goes into it */
void ttylog_open(TtyLog*, int fd);

/* stops the log and frees what was not taken */
void ttylog_close(TtyLog*);

/* appends len bytes, dropped silently when out of memory */
void ttylog_add(TtyLog*, const void* data, size_t len);

/* the entries logged so far, the caller frees each with free() */
TtyEntry* ttylog_take(TtyLog*);

/* true while any log is open on this thread */
int ttylog_active(void);

/* appends to every open log of fd */
void ttylog_tap(int fd, const void* data, size_t len);

#endif /* TTYLOG_H */
