import json
import sys

import click


@click.group('flock')
def flock():
    """Run and manage Flock Control on a bench that Pilot manages."""


@flock.command('run')
@click.argument('name', type=click.Choice(['internal', 'gateway', 'transcription', 'recorder']))
def run_process(name):
    """Run one of Control's processes. Pilot starts these."""
    from flock_control import pilot
    pilot.run(name)


@flock.command('node')
@click.argument('action', type=click.Choice(['list', 'secret', 'drain', 'activate', 'retire']))
@click.argument('name', required=False)
def node(action, name):
    """List Media Nodes, or give one a secret or a status."""
    import frappe

    from flock_control import pilot
    from flock_control.authority import node_access, nodes
    if (action == 'list') == bool(name):
        raise click.UsageError('Give a node name, except with list')
    pilot.prepare(pilot.find_site())
    try:
        if action == 'list':
            result = nodes.listing()
        elif action == 'secret':
            result = node_access.issue_secret(name)
        else:
            result = nodes.set_status(name, {'drain': 'Draining', 'activate': 'Active', 'retire': 'Retired'}[action])
        frappe.db.commit()
        click.echo(json.dumps(result, indent=1, default=str))
    finally:
        frappe.destroy()


@flock.command('tern')
@click.argument('action', type=click.Choice(['list', 'secret', 'retire']))
@click.argument('name', required=False)
def tern(action, name):
    """List Tern Nodes, give one the secret it gets its Datum token with, or retire one."""
    import frappe

    from flock_control import pilot
    from flock_control.authority import tern_nodes
    if (action == 'list') == bool(name):
        raise click.UsageError('Give a node name, except with list')
    pilot.prepare(pilot.find_site())
    try:
        if action == 'list':
            result = tern_nodes.listing()
        else:
            result = {'secret': tern_nodes.issue_secret, 'retire': tern_nodes.retire}[action](name)
        frappe.db.commit()
        click.echo(json.dumps(result, indent=1))
    finally:
        frappe.destroy()


@flock.command('beacon-token')
def beacon_token():
    """Replace the token that Beacon reads the list of machines with."""
    import frappe

    from flock_control import beacon, pilot
    pilot.prepare(pilot.find_site())
    try:
        result = beacon.issue_token()
        frappe.db.commit()
        click.echo(json.dumps(result))
    finally:
        frappe.destroy()


@flock.command('provision', context_settings={'ignore_unknown_options': True, 'help_option_names': []})
@click.argument('arguments', nargs=-1, type=click.UNPROCESSED)
def provision(arguments):
    """Manage projects and provisioner tokens; see `flock provision --help`."""
    import frappe

    from flock_control import pilot, provisioning
    site = pilot.find_site()
    pilot.prepare(site)
    frappe.destroy()
    sys.argv = ['flock provision', *arguments]
    provisioning.main()


commands = [flock]
