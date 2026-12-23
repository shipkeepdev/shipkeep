package commands

import (
	"context"
	"errors"
	"fmt"

	"github.com/shipkeepdev/shipkeep/cli/internal/client"
	"github.com/shipkeepdev/shipkeep/cli/internal/mcpserver"
	"github.com/shipkeepdev/shipkeep/cli/internal/mcpserver/routes"
	"github.com/shipkeepdev/shipkeep/lib/buildinfo"
)

// mcp answers an assistant's program on the standard streams. Nothing else may write to the output:
// it holds the protocol.
func (a *App) mcp(ctx context.Context, args []string) error {
	set := a.flags("mcp")
	environment := set.String("env", a.Getenv("SHIPKEEP_ENV"), "environment ID, to keep the assistant to this one; by default, each one the token reaches")
	readOnly := set.Bool("read-only", false, "offer only the tools that change nothing")
	if err := parse(set, args); err != nil {
		return err
	}
	if *environment != "" && !resourceID.MatchString(*environment) {
		return errors.New("--env is not a valid ID")
	}
	api, err := a.connectAs(client.MCP)
	if err != nil {
		return err
	}
	server, err := mcpserver.New(ctx, routes.New(api), mcpserver.Options{
		Version: buildinfo.Version, Environment: *environment, ReadOnly: *readOnly,
	})
	if err != nil {
		return err
	}
	_, _ = fmt.Fprintln(a.Err, server.Summary())
	return server.Run(ctx, a.In, a.Out)
}
