package mcpserver

// tools is the closed list of ADR 0040, section 2, in its order.
var tools = []tool{
	{
		name: "list_environments", title: "List environments",
		description: "Lists the environments that this token reaches, with their project and what the token may do there. Start here: the other tools take the id of one of them.",
		offered:     readsEnvironments,
		add:         handled((*Server).listEnvironments),
	},
	{
		name: "list_servers", title: "List servers",
		description: "Lists the servers of the organization: name, state, labels, and the domain under which their applications get an address.",
		offered:     inOrganization(manageServers),
		add:         handled((*Server).listServers),
	},
	{
		name: "list_repositories", title: "List repositories",
		description: "Lists the GitHub repositories that the organization connected to Shipkeep.",
		offered:     inOrganization(readOrganization),
		add:         handled((*Server).listRepositories),
	},
	{
		name: "list_applications", title: "List applications",
		description: "Lists the applications of an environment, with their latest deployment and their addresses.",
		offered:     readsEnvironments,
		add:         handled((*Server).listApplications),
	},
	{
		name: "get_application", title: "Get an application",
		description: "Gives an application's configuration, its latest deployment, its replicas, its addresses and the secrets that it still needs.",
		offered:     readsEnvironments,
		add:         handled((*Server).getApplication),
	},
	{
		name: "list_deployments", title: "List deployments",
		description: "Lists the latest deployments of an application, the newest first: the release that each one ran, which one serves, and why those that failed did.",
		offered:     readsEnvironments,
		add:         handled((*Server).listDeployments),
	},
	{
		name: "follow_deployment", title: "Follow a deployment",
		description: "Waits up to 50 seconds for a deployment to end, then says its state, its steps and why it failed. When it has not ended, call it again.",
		offered:     readsEnvironments,
		add:         handled((*Server).followDeployment),
	},
	{
		name: "read_logs", title: "Read logs",
		description: "Reads the latest lines of an application, or the output of a deployment's build or release command.",
		offered:     readsEnvironments,
		add:         handled((*Server).readLogs),
	},
	{
		name: "list_secret_names", title: "List secret names",
		description: "Lists the names of an environment's secrets. Nothing gives their values.",
		offered:     readsEnvironments,
		add:         handled((*Server).listSecretNames),
	},
	{
		name: "config_schema", title: "Schema of shipkeep.yml",
		description: "Gives the JSON Schema of shipkeep.yml, with what each field does.",
		local:       true,
		add:         handled((*Server).configSchema),
	},
	{
		name: "check_config", title: "Check a shipkeep.yml",
		description: "Checks the text of a shipkeep.yml on this machine, and says what is wrong and where.",
		local:       true,
		add:         handled((*Server).checkConfig),
	},
	{
		name: "propose_config", title: "Propose a shipkeep.yml",
		description: "Reads a connected repository on GitHub, and answers the applications found there and the shipkeep.yml that Shipkeep proposes. It writes nothing: write the file in the user's own copy of the code, for them to review and push. At most ten readings a minute.",
		offered: func(r *reach) bool {
			return r.anyOrganization(readOrganization) && r.anyEnvironment(runDeployments)
		},
		add: handled((*Server).proposeConfig),
	},
	{
		name: "create_application", title: "Create an application",
		description: "Creates an application in an environment, from the text of a configuration that runs an image, or from a connected repository whose branch holds a shipkeep.yml. It does not deploy it.",
		changes:     true,
		offered:     deploysSomewhere,
		add:         handled((*Server).createApplication),
	},
	{
		name: "change_configuration", title: "Change a configuration",
		description: "Replaces the configuration that Shipkeep keeps for an application that runs an image. The next deployment uses it. An application that comes from a repository changes there, not here.",
		changes:     true, replaces: true,
		offered: deploysSomewhere,
		add:     handled((*Server).changeConfiguration),
	},
	{
		name: "deploy", title: "Deploy",
		description: "Queues a deployment of an application: its current configuration and, for one that comes from a repository, the last commit of its branch that Shipkeep accepted. When it is healthy, it replaces what serves now.",
		changes:     true, replaces: true,
		offered: deploysSomewhere,
		add:     handled((*Server).deploy),
	},
	{
		name: "roll_back", title: "Roll back",
		description: "Queues a deployment of the release that an earlier deployment ran, which replaces what serves now. Choose it with list_deployments, and tell the user which one it is. The data of databases and volumes does not change, and no release command runs. The next deployment, or push, brings back the current configuration and commit.",
		changes:     true, replaces: true,
		offered: deploysSomewhere,
		add:     handled((*Server).rollBack),
	},
	{
		name: "request_deletion", title: "Ask a person to delete",
		description: "Deletes nothing. It answers the page where a person deletes an application or a database, and what goes with it.",
		offered:     readsEnvironments,
		add:         handled((*Server).requestDeletion),
	},
}
