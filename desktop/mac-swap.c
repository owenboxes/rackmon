// Private staging directory is cwd. Only the old app can arm the helper,
// after cleanStop has reaped the guard (which reaps the bundled node).
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>

static int mark(const char *name) {
    int fd = open(name, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (fd < 0) return -1;
    close(fd);
    return 0;
}

static int launch(const char *app, int wait_for_open) {
    pid_t child = fork();
    if (child < 0) return -1;
    if (!child) {
        if (chdir("/") != 0) _exit(1);
        execl("/usr/bin/open", "open", app, (char *)NULL);
        _exit(1);
    }
    // The restored app may already be waiting for us to exit before cleaning up.
    if (!wait_for_open) return 0;
    int status;
    return waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : -1;
}

static int gone(pid_t pid) {
    return kill(pid, 0) == -1 && errno == ESRCH;
}

int main(int argc, char **argv) {
    if (argc != 4) return 1;
    const char *app = argv[1];
    pid_t parent = atoi(argv[2]), guard = atoi(argv[3]);
    if (parent < 2 || guard < 2 || getchar() != 'Y') return 1;
    for (int i = 0; !gone(parent) || !gone(guard); ++i) {
        if (i >= 600) return 1;
        usleep(100000);
    }
    // Two ordinary moves leave an empty installed path across a power loss.
    // An atomic exchange keeps one complete bundle at that path at all times.
    if (renamex_np("candidate.app", app, RENAME_SWAP)) {
        if (errno == EPERM || errno == EACCES || errno == EROFS) mark("permission");
    } else {
        if (launch(app, 1) == 0) {
            for (int i = 0; i < 900; ++i) {
                if (access("started", F_OK) == 0) return 0;
                usleep(100000);
            }
        }
        // Serialize timeout and startup. A late launcher must not run after rollback.
        if (mark("started") && errno == EEXIST) return 0;
        if (renamex_np("candidate.app", app, RENAME_SWAP)) mark("permission");
    }
    mark("failed");
    return launch(app, 0);
}
