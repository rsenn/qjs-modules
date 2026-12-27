#ifndef _GNU_SOURCE
#define _GNU_SOURCE 1
#endif

#include "ttycapture.h"

#include <errno.h>
#include <stdlib.h>

#if defined(_WIN32) || defined(__EMSCRIPTEN__) || defined(__wasi__)

TtyCapture*
ttycapture_start(int fd) {
  errno = ENOSYS;
  return NULL;
}

TtyEntry*
ttycapture_read(TtyCapture* cap) {
  return NULL;
}

void
ttycapture_stop(TtyCapture* cap) {
}

int
ttycapture_real_fd(int fd) {
  return fd;
}

#else

#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

/* written after the output to learn when the thread got that far, the thread
 * takes it out again */
static const char marker[] = "\033_qjs-ttycapture\007";

#define MARKER_LEN (sizeof(marker) - 1)

struct TtyCapture {
  TtyCapture* next;
  TtyLog log;                     /* its fd is the saved one */
  int fd, saved, rd, wr, wake[2]; /* wr: the end that fd is a copy of */
  pid_t pid;
  pthread_t thread;
  pthread_mutex_t mutex; /* log, seen, busy and progress */
  pthread_cond_t cond;
  unsigned long sent, seen, progress;
  unsigned long long bytes; /* read from the capture */
  int busy;       /* the thread is writing to the real descriptor */
  size_t matched; /* bytes of the marker held back */
#ifdef TIOCGWINSZ
  struct winsize size;
#endif
};

static TtyCapture* captures;
static pthread_mutex_t captures_mutex = PTHREAD_MUTEX_INITIALIZER;

/* to the real descriptor and into the log */
static void
ttycapture_emit(TtyCapture* cap, const char* data, size_t len) {
  size_t done = 0;
  ssize_t r;

  if(!len)
    return;

  pthread_mutex_lock(&cap->mutex);
  ttylog_add(&cap->log, data, len);
  cap->bytes += len;
  cap->busy = 1;
  pthread_mutex_unlock(&cap->mutex);

  while(done < len) {
    if((r = write(cap->saved, data + done, len - done)) >= 0) {
      done += r;

      pthread_mutex_lock(&cap->mutex);
      cap->progress++;
      pthread_mutex_unlock(&cap->mutex);
    } else if(errno == EAGAIN) {
      struct pollfd p = {cap->saved, POLLOUT, 0};

      poll(&p, 1, -1);
    } else if(errno != EINTR) {
      break;
    }
  }

  pthread_mutex_lock(&cap->mutex);
  cap->busy = 0;
  cap->progress++;
  pthread_mutex_unlock(&cap->mutex);
}

/* takes the markers out of what was read */
static void
ttycapture_filter(TtyCapture* cap, const char* data, size_t len) {
  char out[4096 + MARKER_LEN];
  size_t i, n = 0;

  for(i = 0; i < len; i++) {
    if(data[i] == marker[cap->matched]) {
      if(++cap->matched < MARKER_LEN)
        continue;

      /* what came before the marker is logged before it counts as seen */
      ttycapture_emit(cap, out, n);
      n = cap->matched = 0;

      pthread_mutex_lock(&cap->mutex);

      if(cap->seen < cap->sent)
        cap->seen++;

      pthread_cond_broadcast(&cap->cond);
      pthread_mutex_unlock(&cap->mutex);
      continue;
    }

    /* not the marker after all. its first byte occurs nowhere else in it */
    memcpy(out + n, marker, cap->matched);
    n += cap->matched;
    cap->matched = 0;

    if(data[i] == marker[0])
      cap->matched = 1;
    else
      out[n++] = data[i];
  }

  ttycapture_emit(cap, out, n);
}

/* copies the size of the real terminal when it changed */
static void
ttycapture_resize(TtyCapture* cap) {
#ifdef TIOCGWINSZ
  struct winsize ws;

  if(ioctl(cap->saved, TIOCGWINSZ, &ws) == 0 && (ws.ws_col != cap->size.ws_col || ws.ws_row != cap->size.ws_row)) {
    cap->size = ws;
    ioctl(cap->rd, TIOCSWINSZ, &ws);
  }
#endif
}

static void*
ttycapture_thread(void* arg) {
  TtyCapture* cap = arg;
  struct pollfd fds[2] = {{cap->rd, POLLIN, 0}, {cap->wake[0], POLLIN, 0}};
  char buf[4096];
  ssize_t r;
  int stop = 0, left = 256; /* reads after the stop, a child may not end */

  for(;;) {
    /* once asked to stop, only what is there already */
    if(poll(fds, 2, stop ? 0 : 200) < 0 && errno != EINTR)
      break;

    ttycapture_resize(cap);

    if(fds[1].revents) {
      stop = 1;
      fds[1].fd = -1;
      continue;
    }

    if(fds[0].revents) {
      if((r = read(cap->rd, buf, sizeof(buf))) > 0) {
        ttycapture_filter(cap, buf, r);

        if(stop && !--left)
          break;

        continue;
      }

      /* EIO: every slave is closed */
      if(r == 0 || (errno != EINTR && errno != EAGAIN))
        fds[0].fd = -1;
    }

    if(stop)
      break;
  }

  ttycapture_emit(cap, marker, cap->matched);
  return NULL;
}

/* a descriptor that children don't inherit, clear of 0-2 */
static int
ttycapture_dup(int fd) {
  return fcntl(fd, F_DUPFD_CLOEXEC, 10);
}

/* pty[0] is read by the thread, pty[1] takes the place of fd */
static int
ttycapture_open(TtyCapture* cap, int pty[2]) {
  struct termios tio;
  const char* name;

  if(!isatty(cap->fd) || tcgetattr(cap->fd, &tio)) {
    if(pipe(pty))
      return -1;

    fcntl(pty[0], F_SETFD, FD_CLOEXEC);
    fcntl(pty[1], F_SETFD, FD_CLOEXEC);
    return 0;
  }

  if((pty[0] = posix_openpt(O_RDWR | O_NOCTTY)) < 0)
    return -1;

  fcntl(pty[0], F_SETFD, FD_CLOEXEC);

  if(grantpt(pty[0]) || unlockpt(pty[0]) || !(name = ptsname(pty[0])) || (pty[1] = open(name, O_RDWR | O_NOCTTY | O_CLOEXEC)) < 0) {
    close(pty[0]);
    return -1;
  }

  /* the bytes go through unchanged, the real terminal does the processing */
  tio.c_oflag &= ~OPOST;
  tcsetattr(pty[1], TCSANOW, &tio);
  return 0;
}

static void
ttycapture_atexit(void) {
  TtyCapture* cap;

  for(;;) {
    pthread_mutex_lock(&captures_mutex);

    for(cap = captures; cap && cap->pid != getpid(); cap = cap->next) {
    }

    pthread_mutex_unlock(&captures_mutex);

    if(!cap)
      break;

    ttycapture_stop(cap);
  }
}

int
ttycapture_real_fd(int fd) {
  TtyCapture* cap;

  pthread_mutex_lock(&captures_mutex);

  for(cap = captures; cap; cap = cap->next)
    if(cap->fd == fd) {
      fd = cap->saved;
      break;
    }

  pthread_mutex_unlock(&captures_mutex);
  return fd;
}

TtyCapture*
ttycapture_start(int fd) {
  static int registered;
  TtyCapture* cap;
  sigset_t all, old;
  int pty[2], err;

  if(ttycapture_real_fd(fd) != fd) {
    errno = EBUSY;
    return NULL;
  }

  if(!(cap = calloc(1, sizeof(TtyCapture))))
    return NULL;

  cap->fd = fd;
  cap->pid = getpid();
  fflush(NULL);

  if((cap->saved = ttycapture_dup(fd)) < 0)
    goto fail;

  if(ttycapture_open(cap, pty))
    goto fail_saved;

  if(pipe(cap->wake))
    goto fail_pty;

  fcntl(cap->wake[0], F_SETFD, FD_CLOEXEC);
  fcntl(cap->wake[1], F_SETFD, FD_CLOEXEC);

  cap->rd = pty[0];
  ttylog_init(&cap->log, cap->saved);
  pthread_mutex_init(&cap->mutex, NULL);
  pthread_cond_init(&cap->cond, NULL);
  ttycapture_resize(cap);

  /* signals stay with the threads that handle them */
  sigfillset(&all);
  pthread_sigmask(SIG_SETMASK, &all, &old);
  err = pthread_create(&cap->thread, NULL, ttycapture_thread, cap);
  pthread_sigmask(SIG_SETMASK, &old, NULL);

  if(err) {
    errno = err;
    goto fail_wake;
  }

  cap->wr = ttycapture_dup(pty[1]);
  dup2(pty[1], fd);
  close(pty[1]);

  pthread_mutex_lock(&captures_mutex);
  cap->next = captures;
  captures = cap;

  if(!registered) {
    atexit(ttycapture_atexit);
    registered = 1;
  }

  pthread_mutex_unlock(&captures_mutex);
  return cap;

fail_wake:
  close(cap->wake[0]);
  close(cap->wake[1]);
fail_pty:
  close(pty[0]);
  close(pty[1]);
fail_saved:
  close(cap->saved);
fail:
  free(cap);
  return NULL;
}

/* more than a pipe or pseudo-terminal holds: a marker is lost when this much
 * came after it */
#define MARKER_AHEAD (1024 * 1024)

/* writes the marker.  the program may have set O_NONBLOCK, then this waits as
 * long as the thread is at work */
static int
ttycapture_mark(TtyCapture* cap) {
  size_t done = 0;
  ssize_t r;
  int busy;

  while(done < MARKER_LEN) {
    /* not through fd, the program may have redirected it */
    if((r = write(cap->wr, marker + done, MARKER_LEN - done)) >= 0) {
      done += r;
    } else if(errno == EAGAIN) {
      struct pollfd p = {cap->wr, POLLOUT, 0};

      if(poll(&p, 1, 1000) != 0)
        continue;

      pthread_mutex_lock(&cap->mutex);
      busy = cap->busy;
      pthread_mutex_unlock(&cap->mutex);

      if(!busy)
        return 0;
    } else if(errno != EINTR) {
      return 0;
    }
  }

  return 1;
}

/* waits for the thread to get to the end of what was written, for as long as
 * the real descriptor takes it.  gives the marker up when the thread was idle
 * for a second, or read far more than can be ahead of it: a child writing at
 * the same time could have split it */
static void
ttycapture_sync(TtyCapture* cap) {
  struct timespec until;
  unsigned long progress;
  unsigned long long start;
  int sent;

  fflush(NULL);

  pthread_mutex_lock(&cap->mutex);
  cap->sent++;
  start = cap->bytes;
  pthread_mutex_unlock(&cap->mutex);

  sent = ttycapture_mark(cap);

  pthread_mutex_lock(&cap->mutex);

  if(!sent)
    cap->sent = cap->seen;

  while(cap->seen < cap->sent) {
    progress = cap->progress;
    clock_gettime(CLOCK_REALTIME, &until);
    until.tv_sec++;

    if((pthread_cond_timedwait(&cap->cond, &cap->mutex, &until) && !cap->busy && progress == cap->progress) || cap->bytes - start > MARKER_AHEAD)
      cap->sent = cap->seen;
  }

  pthread_mutex_unlock(&cap->mutex);
}

/* is fd still the capture, and not something the program put there */
static int
ttycapture_owns(TtyCapture* cap) {
  struct stat a, b;

  return fstat(cap->fd, &a) == 0 && fstat(cap->wr, &b) == 0 && a.st_dev == b.st_dev && a.st_ino == b.st_ino && a.st_rdev == b.st_rdev;
}

TtyEntry*
ttycapture_read(TtyCapture* cap) {
  TtyEntry* head;

  /* a forked child has no thread */
  if(cap->pid != getpid())
    return NULL;

  ttycapture_sync(cap);

  pthread_mutex_lock(&cap->mutex);
  head = ttylog_take(&cap->log);
  pthread_mutex_unlock(&cap->mutex);
  return head;
}

void
ttycapture_stop(TtyCapture* cap) {
  TtyCapture** p;

  if(cap->pid == getpid()) {
    ttycapture_sync(cap);

    if(ttycapture_owns(cap))
      dup2(cap->saved, cap->fd);

    /* never wait for the end of the stream, a child may still hold it */
    while(write(cap->wake[1], "", 1) < 0 && errno == EINTR) {
    }

    pthread_join(cap->thread, NULL);
  } else if(ttycapture_owns(cap)) {
    dup2(cap->saved, cap->fd);
  }

  pthread_mutex_lock(&captures_mutex);

  for(p = &captures; *p; p = &(*p)->next)
    if(*p == cap) {
      *p = cap->next;
      break;
    }

  pthread_mutex_unlock(&captures_mutex);

  ttylog_close(&cap->log);
  close(cap->rd);
  close(cap->wr);
  close(cap->wake[0]);
  close(cap->wake[1]);
  close(cap->saved);
  pthread_mutex_destroy(&cap->mutex);
  pthread_cond_destroy(&cap->cond);
  free(cap);
}

#endif
