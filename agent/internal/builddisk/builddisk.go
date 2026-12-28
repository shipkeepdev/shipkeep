// Package builddisk keeps builds from filling the disk of the applications (ADR 0030).
//
// Builds write to a filesystem of their own, an image on the server's disk, and never hold more
// than its size (#548). The image takes the server's disk as builds write, and gives it back when
// their cache goes, so that a new server does not start with a fifth of its disk taken. The disk
// can therefore run short before the image is full: a build starts only when it has room, and is
// stopped, with its cache removed, when the disk nears what applications and databases need.
package builddisk

import (
	"errors"
	"fmt"
	"io/fs"

	"golang.org/x/sys/unix"
)

const (
	gib = 1 << 30
	// minRoom is what a build finds above the floor when it starts, or all the image can still take.
	minRoom = gib
	// The floor builds leave free: a twentieth of the disk, between these two.
	minFloor = 2 * gib
	maxFloor = 10 * gib
	// blockUnit is the unit of a file's allocated blocks, whatever its file system's own.
	blockUnit = 512
)

// Image and Mount are where deploy/install.sh makes the builds' filesystem.
const (
	Image = "/var/lib/shipkeep-build.img"
	Mount = "/var/lib/shipkeep-build"
)

// Disk is the builds' filesystem of a server.
type Disk struct {
	// Image is the file that holds it, on the server's disk.
	Image string
	// Mount is where it is mounted.
	Mount string
}

// Use is what builds take of the server's disk, and what that disk has left, at one moment.
type Use struct {
	// Size is the image's: builds never hold more. 0 when builds do not write to the server's disk:
	// the operator gave them one, or this server has no builder.
	Size uint64
	// Taken is what the image takes of the server's disk.
	Taken uint64
	// Unwritten is what builds wrote that the image has not taken yet, still in memory.
	Unwritten uint64
	// Total and Free are the server's disk, the one that holds the image.
	Total, Free uint64
}

// Measure reads the disk now. It costs three system calls.
func (d Disk) Measure() (Use, error) {
	size, taken, _, err := d.image()
	if err != nil || size == 0 {
		return Use{}, err
	}
	var disk, builds unix.Statfs_t
	if err := unix.Statfs(d.Image, &disk); err != nil {
		return Use{}, fmt.Errorf("statfs of the builds' image: %w", err)
	}
	if err := unix.Statfs(d.Mount, &builds); err != nil {
		return Use{}, fmt.Errorf("statfs of the builds' filesystem: %w", err)
	}
	use := Use{Size: size, Taken: taken, Total: disk.Blocks * block(&disk), Free: disk.Bavail * block(&disk)}
	if used := (builds.Blocks - builds.Bfree) * block(&builds); used > taken {
		use.Unwritten = min(used-taken, size-taken)
	}
	return use, nil
}

// On is the most builds may take of the disk that holds path, and what they take now: both 0 when
// they take none of it.
func (d Disk) On(path string) (size, taken uint64) {
	size, taken, device, err := d.image()
	if err != nil || size == 0 {
		return 0, 0
	}
	var there unix.Stat_t
	if err := unix.Stat(path, &there); err != nil || there.Dev != device {
		return 0, 0
	}
	return size, taken
}

// image reads the image's size, what it takes, and the device it is on; zeros without an image.
func (d Disk) image() (size, taken, device uint64, err error) {
	var file unix.Stat_t
	// Lstat: a link in its place is not the installer's image.
	if err := unix.Lstat(d.Image, &file); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return 0, 0, 0, nil
		}
		return 0, 0, 0, fmt.Errorf("stat of the builds' image: %w", err)
	}
	if file.Mode&unix.S_IFMT != unix.S_IFREG || file.Size <= 0 || file.Blocks < 0 {
		return 0, 0, 0, nil
	}
	size = uint64(file.Size)
	// The file's own metadata counts in its blocks: a full image takes a little more than its size.
	return size, min(uint64(file.Blocks)*blockUnit, size), file.Dev, nil
}

func block(fs *unix.Statfs_t) uint64 {
	return uint64(fs.Bsize) //nolint:gosec // a block size is positive
}

// Floor is the free space builds leave to the applications, the databases and the system.
func (u Use) Floor() uint64 { return min(max(u.Total/20, minFloor), maxFloor) }

// growth is what the image may still take of the disk.
func (u Use) growth() uint64 { return u.Size - u.Taken }

// needs is the free disk a build starts from. An image that took all of its size, as every one did
// before v0.1.0-beta.15, needs none: its builds write where they already are.
func (u Use) needs() uint64 {
	if u.growth() == 0 {
		return 0
	}
	return u.Floor() + u.Unwritten + min(minRoom, u.growth())
}

// starts says whether a build may start.
func (u Use) starts() bool { return u.Free >= u.needs() }

// short says whether a running build must stop: what it wrote, once it is on the disk, leaves less
// than the floor.
func (u Use) short() bool { return u.growth() > 0 && u.Free < u.Floor()+u.Unwritten }
