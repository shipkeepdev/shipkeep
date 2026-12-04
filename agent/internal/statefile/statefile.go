// Package statefile reads and writes the agent's state files: regular 0600 files, never links,
// replaced whole, and protobuf state stripped of what the agent does not know (THREAT_MODEL).
package statefile

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/descriptorpb"
)

// ErrUntrusted refuses a state file that is a link, is readable by anyone but its owner, or has a
// size it cannot have.
var ErrUntrusted = errors.New("must be a regular 0600 file of the expected size")

// Read reads name in dir: a regular 0600 file, never a link, of at most limit bytes.
// It returns an error wrapping fs.ErrNotExist when there is none.
func Read(dir, name string, limit int64) ([]byte, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, fmt.Errorf("open state directory: %w", err)
	}
	defer root.Close() //nolint:errcheck // read-only directory handle
	info, err := root.Lstat(name)
	if err != nil {
		return nil, fmt.Errorf("inspect %s: %w", name, err)
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 || info.Size() > limit {
		return nil, fmt.Errorf("%s %w", name, ErrUntrusted)
	}
	file, err := root.Open(name)
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", name, err)
	}
	defer file.Close() //nolint:errcheck // read-only file
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", name, err)
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("%s %w", name, ErrUntrusted)
	}
	return data, nil
}

// Write replaces name in dir with data, 0600, whole or not at all: a temporary file is
// written and synced, takes the name, and the directory is synced.
func Write(dir, name string, data []byte) error {
	file, err := os.CreateTemp(dir, "."+name+"-*")
	if err != nil {
		return fmt.Errorf("create %s: %w", name, err)
	}
	defer os.Remove(file.Name()) //nolint:errcheck // gone once renamed
	defer file.Close()           //nolint:errcheck // closed before the rename below
	// CreateTemp asks for 0600 but the umask can take more away (0400 under umask 0277), and the
	// readers refuse anything but 0600: the mode is set whole before the data is written.
	if err := file.Chmod(0o600); err != nil {
		return fmt.Errorf("set the mode of %s: %w", name, err)
	}
	if _, err := file.Write(data); err != nil {
		return fmt.Errorf("write %s: %w", name, err)
	}
	if err := file.Sync(); err != nil {
		return fmt.Errorf("sync %s: %w", name, err)
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("close %s: %w", name, err)
	}
	if err := os.Rename(file.Name(), filepath.Join(dir, name)); err != nil {
		return fmt.Errorf("store %s: %w", name, err)
	}
	directory, err := os.Open(dir) //nolint:gosec // the agent's own state directory, never remote input
	if err != nil {
		return fmt.Errorf("open state directory: %w", err)
	}
	defer directory.Close() //nolint:errcheck // sync result checked below
	if err := directory.Sync(); err != nil {
		return fmt.Errorf("sync state directory: %w", err)
	}
	return nil
}

// Strip removes, in message and every message it holds, the unknown fields and the fields
// marked debug_redact.
func Strip(message protoreflect.Message) {
	message.SetUnknown(nil)
	message.Range(func(field protoreflect.FieldDescriptor, value protoreflect.Value) bool {
		if options, ok := field.Options().(*descriptorpb.FieldOptions); ok && options.GetDebugRedact() {
			message.Clear(field)
			return true
		}
		switch {
		case field.IsMap():
			if field.MapValue().Kind() == protoreflect.MessageKind {
				value.Map().Range(func(_ protoreflect.MapKey, entry protoreflect.Value) bool {
					Strip(entry.Message())
					return true
				})
			}
		case field.IsList():
			if field.Kind() == protoreflect.MessageKind {
				for index := range value.List().Len() {
					Strip(value.List().Get(index).Message())
				}
			}
		case field.Kind() == protoreflect.MessageKind:
			Strip(value.Message())
		}
		return true
	})
}
