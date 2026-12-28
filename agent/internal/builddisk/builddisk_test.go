package builddisk

import (
	"os"
	"path/filepath"
	"testing"
)

func TestTheRoomABuildNeeds(t *testing.T) {
	small := Use{Size: 10 * gib, Taken: gib, Total: 40 * gib}
	with := func(base Use, change func(*Use)) Use {
		change(&base)
		return base
	}
	for name, c := range map[string]struct {
		use           Use
		needs         uint64
		starts, short bool
	}{
		"room":                    {with(small, func(u *Use) { u.Free = 20 * gib }), 3 * gib, true, false},
		"exactly what it needs":   {with(small, func(u *Use) { u.Free = 3 * gib }), 3 * gib, true, false},
		"a byte short":            {with(small, func(u *Use) { u.Free = 3*gib - 1 }), 3 * gib, false, false},
		"at the floor":            {with(small, func(u *Use) { u.Free = 2 * gib }), 3 * gib, false, false},
		"under the floor":         {with(small, func(u *Use) { u.Free = 2*gib - 1 }), 3 * gib, false, true},
		"written, not on disk":    {with(small, func(u *Use) { u.Free, u.Unwritten = 4*gib, 3*gib }), 6 * gib, false, true},
		"little left to take":     {with(small, func(u *Use) { u.Free, u.Taken = 2*gib+1, 10*gib-1 }), 2*gib + 1, true, false},
		"all of it taken already": {with(small, func(u *Use) { u.Taken = 10 * gib }), 0, true, false},
		"a disk of its own":       {Use{}, 0, true, false},
		"a twentieth of 100 GiB":  {Use{Size: 20 * gib, Total: 100 * gib, Free: 5 * gib}, 6 * gib, false, false},
		"never more than 10 GiB":  {Use{Size: 100 * gib, Total: 4096 * gib, Free: 11 * gib}, 11 * gib, true, false},
	} {
		if c.use.needs() != c.needs || c.use.starts() != c.starts || c.use.short() != c.short {
			t.Errorf("%s: needs %d, starts %t, short %t", name, c.use.needs(), c.use.starts(), c.use.short())
		}
	}
}

func TestReadsWhatTheImageTakes(t *testing.T) {
	dir := t.TempDir()
	disk := Disk{Image: filepath.Join(dir, "builds.img"), Mount: dir}
	// No image: the operator gave the builds a disk, or this server has no builder.
	if use, err := disk.Measure(); err != nil || use != (Use{}) {
		t.Fatalf("without an image: %+v, %v", use, err)
	}
	if size, taken := disk.On(dir); size != 0 || taken != 0 {
		t.Fatalf("without an image: %d of %d", taken, size)
	}
	// An image that takes what was written to it, and not its size.
	file, err := os.Create(disk.Image)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := file.Write(make([]byte, 1<<20)); err != nil {
		t.Fatal(err)
	}
	if err := file.Truncate(64 << 20); err != nil {
		t.Fatal(err)
	}
	if err := file.Sync(); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	size, taken := disk.On(dir)
	if size != 64<<20 || taken < 1<<20 || taken >= 8<<20 {
		t.Fatalf("takes %d of %d", taken, size)
	}
	use, err := disk.Measure()
	if err != nil || use.Size != size || use.Taken != taken || use.Total == 0 || use.Free > use.Total || use.Unwritten > size-taken {
		t.Fatalf("measured %+v, %v", use, err)
	}
	// Another disk than the image's: what builds take is not taken from it.
	if size, taken := disk.On("/proc"); size != 0 || taken != 0 {
		t.Fatalf("on another disk: %d of %d", taken, size)
	}
	// A link in its place is not the installer's image.
	link := Disk{Image: filepath.Join(dir, "link.img"), Mount: dir}
	if err := os.Symlink(disk.Image, link.Image); err != nil {
		t.Fatal(err)
	}
	if use, err := link.Measure(); err != nil || use != (Use{}) {
		t.Fatalf("a link: %+v, %v", use, err)
	}
}
