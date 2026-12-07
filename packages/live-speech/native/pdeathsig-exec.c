#define _POSIX_C_SOURCE 200809L
#include <signal.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc < 3) return 1;
  char *end = NULL;
  long parent = strtol(argv[1], &end, 10);
  if (*argv[1] == '\0' || *end != '\0' || parent <= 1) return 1;
  if (prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0) != 0) return 1;
  if (getppid() != (pid_t)parent) return 1;
  execvp(argv[2], argv + 2);
  return 127;
}
