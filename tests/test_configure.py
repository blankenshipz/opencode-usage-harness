import tests  # noqa: F401  isolation guard: fresh temp HARNESS_STATE_DIR, refuses a live one
import contextlib
import io
import re
import unittest
from unittest import mock
import copy
import json
import os
from pathlib import Path
import subprocess
import tempfile
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import configure
from configure import profile, namespace_harness_agents, DANGEROUS_SHELL_ASK, SECRET_SHELL_ASK, DANGEROUS_COMMAND_ASK, WRAPPED_COMMAND_ASK, ENV_TEMPLATE_SHELL_ALLOW, SECRET_CODE_SHELL_ALLOW, SECRET_REASSERT_SHELL_ASK, ALLOWLIST_SHELL_ALLOW, BUILDER_FILE_WRITE_GUIDANCE, atomic_write_text

class ConfigureTests(unittest.TestCase):
    def test_roles_and_safe_public_defaults(self):
        p=profile({k:'openai/fixture#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')})
        self.assertEqual(p['enabled_providers'],['openai'])
        self.assertEqual(p['permissions'][0]['effect'],'ask')
        protected = {'action':'edit','resource':'*anthropic-financial-policy.json','effect':'deny'}
        external_grants = {'action':'edit','resource':'*external-write-grants.json','effect':'deny'}
        self.assertIn(protected, p['permissions'])
        self.assertIn(external_grants, p['permissions'])
        for role in ('scout','builder','quick-builder','reviewer'):
            self.assertIn({'action':'large_file_summary','resource':'*','effect':'deny'},p['agents'][role]['permissions'])
            self.assertIn(protected,p['agents'][role]['permissions'])
            self.assertIn(external_grants,p['agents'][role]['permissions'])
        self.assertEqual(len(p['plugins']),4)
        for name in ('build','plan','general','explore'):
            self.assertFalse(p['agents'][name]['disabled'])
            self.assertNotIn('system',p['agents'][name])
            self.assertNotIn('model',p['agents'][name])
            self.assertIn({'action':'task_*','resource':'*','effect':'deny'},p['agents'][name]['permissions'])
        self.assertIn({'action':'edit','resource':'*','effect':'deny'},p['agents']['plan']['permissions'])
        self.assertIn({'action':'edit','resource':'~/.opencode/plan/*','effect':'allow'},p['agents']['plan']['permissions'])
        verifier = p['agents']['harness-verifier']
        self.assertIn({'action':'edit','resource':'*','effect':'deny'}, verifier['permissions'])
        self.assertNotIn({'action':'shell','resource':'*','effect':'deny'}, verifier['permissions'])
        self.assertIn('not a read-only sandbox', verifier['system'])
        self.assertEqual(p['default_agent'], 'harness-router')
        for role in ('router','builder','quick-builder','reviewer'):
            self.assertFalse(p['agents'][f'harness-{role}'].get('hidden', False))
            self.assertTrue(p['agents'][role]['hidden'])
        router_children = {(r['action'], r['resource']) for r in p['agents']['harness-router']['permissions']}
        self.assertIn(('subagent', 'builder'), router_children)
        self.assertIn(('subagent', 'harness-builder'), router_children)

    def test_senior_builder_role_on_strong_and_named_in_guidance(self):
        import configure
        self.assertEqual(configure.ROLES['senior-builder'], ('STRONG', False, False))
        self.assertIn('senior-builder', configure.NAMESPACED_ROLES)
        for word in ('security policy', 'concurrency', 'auth', 'retention', 'new runtime'):
            self.assertIn(word, configure.ROLE_CHOICE_GUIDANCE)
        tiers=('FAST','BALANCED','STRONG','MAXIMUM')
        a=profile({k:f'anthropic/{k.lower()}#medium' for k in tiers})['agents']
        self.assertEqual(a['harness-senior-builder']['model'], 'anthropic/strong#medium')

    def test_default_role_tiers(self):
        tiers=('FAST','BALANCED','STRONG','MAXIMUM')
        p=profile({k:f'anthropic/{k.lower()}#medium' for k in tiers})
        a=p['agents']
        for role in ('coordinator','builder'):
            self.assertEqual(a[role]['model'], 'anthropic/balanced#medium', role)
        for role in ('router','harness-router'):
            self.assertEqual(a[role]['model'], 'anthropic/balanced#medium', role)
        for role in ('router-high','harness-router-high'):
            self.assertEqual(a[role]['model'], 'anthropic/strong#medium', role)
        for role in ('deep-debugger','verifier','reviewer','architect'):
            self.assertEqual(a[f'harness-{role}']['model'], 'anthropic/strong#medium', role)
        self.assertEqual(a['harness-quick-builder']['model'], 'anthropic/fast#medium')
        self.assertIn('harness-quick-builder for routine normal-risk mechanical', a['harness-router']['system'])
        self.assertNotIn('harness-quick-builder for routine', a['harness-builder']['system'])

    def test_reviewers_are_told_to_call_review_verdict(self):
        c = profile({k:'openai/fixture#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')})
        a = c['agents']
        for role in ('harness-reviewer','harness-verifier','reviewer','verifier'):
            self.assertIn('review_verdict', a[role]['system'], role)
        for role in ('harness-router','router','harness-coordinator'):
            self.assertIn('review_verdict', a[role]['system'], role)
        self.assertNotIn('review_verdict', a['harness-builder']['system'])
        self.assertIn('review_verdict', json.dumps(c['permissions']))

    def test_delegating_roles_are_advised_to_register_intent_before_first_handoff(self):
        p=profile({k:'openai/fixture#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')})
        for role in ('harness-router','router','harness-coordinator','coordinator'):
            system=p['agents'][role]['system']
            self.assertIn("Recommended before the first task_dispatch/subagent handoff of a taskId: call task_intent", system)
            self.assertIn("action:'set', expectedRevision:0", system)
            self.assertIn('as intentRevision and the chosen check ids as checkIds', system)
            self.assertIn('A handoff without them still runs', system)
            self.assertNotIn('rejected', system.split('Recommended before the first')[1].split('\n')[0])
        for role in ('harness-builder','harness-verifier','harness-scout'):
            self.assertNotIn('Before the first task_dispatch/subagent handoff', p['agents'][role]['system'])

    def test_only_delegating_roles_may_cancel_their_children(self):
        p=profile({k:'openai/fixture#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')})
        def effect(agent):
            rules=[r for r in p['agents'][agent]['permissions'] if r['action'] in ('task_dispatch_cancel','task_*')]
            return rules[-1]['effect'] if rules else None
        for role in ('harness-router','router','harness-coordinator','coordinator'):
            self.assertEqual(effect(role),'allow')
            self.assertIn('task_dispatch_cancel', p['agents'][role]['system'])
        for role in ('harness-builder','harness-verifier','harness-scout','harness-reviewer','builder'):
            self.assertEqual(effect(role),'deny')
            self.assertNotIn('task_dispatch_cancel', p['agents'][role]['system'])
        for builtin in ('build','plan','general','explore'):
            self.assertEqual(effect(builtin),'deny')
        self.assertNotIn('task_dispatch_cancel', {r['action'] for r in p['permissions'] if r['effect']=='allow'})

    def test_task_fit_policy_validation(self):
        models={k:'openai/fixture#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')}
        def policy(rule):
            return {'version':1,'enabled':True,'roles':{'builder':[{'ref':'openai/fixture#medium','taskFit':{'implementation':rule}}]}}
        good={'band':'preferred','evidence_status':'supported','evidence_ref':'fixture-receipt'}
        self.assertEqual(profile(models,routing_policy=policy(good))['enabled_providers'],['openai'])
        self.assertEqual(profile(models,routing_policy=policy({'band':'preferred','evidence_status':'provisional'}))['enabled_providers'],['openai'])
        for rule in [None,{'band':'winner','evidence_status':'supported'}, {'band':'preferred','evidence_status':'supported'}, {**good,'evidence_ref':'private\ntext'}, {**good,'unknown':True}]:
            with self.assertRaises(ValueError):profile(models,routing_policy=policy(rule))
        bad=policy(good);bad['roles']['builder'][0]['taskFit']={'invented':good}
        with self.assertRaises(ValueError):profile(models,routing_policy=bad)

    def test_verifier_artifacts_keep_secret_denials_and_production_readonly(self):
        import fnmatch
        p = profile({t: 'openai/example#medium' for t in ('FAST','BALANCED','STRONG','MAXIMUM')})
        rules = p['agents']['harness-verifier']['permissions']
        def effect(resource):
            matches = [r['effect'] for r in rules if r['action'] == 'edit' and fnmatch.fnmatchcase(resource,r['resource'])]
            return matches[-1]
        for resource in ('.artifacts/check/test_case.py','/workspace/.artifacts/check/input.json'):
            self.assertEqual(effect(resource), 'allow')
        for resource in ('app/main.py','/workspace/app/main.py','.artifacts/check/.env',
                         '.artifacts/check/auth.json','.artifacts/check/private.key',
                         '.artifacts/check/external-write-grants.json'):
            self.assertEqual(effect(resource), 'deny')

    def test_env_templates_are_not_secrets_but_real_env_files_stay_protected(self):
        def native(rules, action, resource):
            # OpenCode 2.0.30 Wildcard.match + Permission.evaluate: last matching rule wins.
            def match(value, pattern):
                escaped = re.sub(r'[.+^${}()|[\]\\]', lambda m: '\\'+m.group(0), pattern).replace('*','.*').replace('?','.')
                if escaped.endswith(' .*'): escaped = escaped[:-3]+'( .*)?'
                return re.fullmatch(escaped, value, re.S) is not None
            found = [r['effect'] for r in rules if match(action, r['action']) and match(resource, r['resource'])]
            return found[-1] if found else None
        templates = ('.env.example','apps/api/.env.sample','/workspace/app/.env.template')
        secrets = ('.env','.env.local','apps/api/.env.production','/w/.env.development.local','.env.example.bak','id.key')
        for policy in ('allowlist','permissive'):
            p = profile({t:'openai/example#medium' for t in ('FAST','BALANCED','STRONG','MAXIMUM')}, shell_policy=policy)
            builder = p['permissions'] + p['agents']['harness-builder']['permissions']
            for action in ('read','edit'):
                for resource in templates: self.assertEqual(native(builder, action, resource), 'allow', (policy, action, resource))
                for resource in secrets: self.assertEqual(native(builder, action, resource), 'deny', (policy, action, resource))
            # Read-only roles still cannot edit templates.
            scout = p['permissions'] + p['agents']['harness-scout']['permissions']
            self.assertEqual(native(scout, 'edit', '.env.example'), 'deny')
            verifier = p['permissions'] + p['agents']['harness-verifier']['permissions']
            self.assertEqual(native(verifier, 'edit', 'app/.env.example'), 'deny')
            self.assertEqual(native(verifier, 'edit', '.artifacts/check/.env.example'), 'allow')
            self.assertEqual(native(verifier, 'edit', '/w/.artifacts/.env.sample'), 'allow')
            self.assertEqual(native(verifier, 'edit', '.artifacts/check/.env.local'), 'deny')
            if policy == 'permissive':
                for command in ('cat .env.example','cat apps/api/.env.sample','head -5 .env.template'):
                    self.assertEqual(native(builder, 'shell', command), 'allow', command)
                for command in ('cat .env','cat .env.local','cat .env.example.bak'):
                    self.assertEqual(native(builder, 'shell', command), 'ask', command)
                # 0.4.0: dangerous-command asks are allow natively; the shell guard decides (hard deny or allow).
                for command in ('rm -rf .env.example','git commit -m x .env.example'):
                    self.assertEqual(native(builder, 'shell', command), 'allow', command)
                # 0.3.4: source/test files named like secrets are code; real secret files still ask.
                for command in ('cat backend/app/agent_search/credentials.py','head -5 app/secret_utils.ts | cat','grep -n x mobile/src/creds/credentials.tsx'):
                    self.assertEqual(native(builder, 'shell', command), 'allow', command)
                for command in ('cat credentials.json','cat secrets.yaml','cat client_secret.json','cat .env x.py','cat server.pem app.py','cat a.key b.ts','cat ~/.aws/credentials'):
                    self.assertEqual(native(builder, 'shell', command), 'ask', command)
                # 0.4.0: git add matches a dangerous-command rule, now allow natively (the guard decides).
                self.assertEqual(native(builder, 'shell', 'git add backend/app/agent_search/credentials.py'), 'allow')
            else:
                self.assertFalse(any(r['resource'] in ENV_TEMPLATE_SHELL_ALLOW for r in builder if r['action']=='shell'))

    def test_namespace_helper_is_idempotent_and_preserves_hidden_compatibility(self):
        agents = {'router': {'system': 'router', 'permissions': [
            {'action': 'subagent', 'resource': 'builder', 'effect': 'allow'},
            {'action': 'subagent', 'resource': '*', 'effect': 'deny'}]},
            'builder': {'system': 'builder', 'permissions': []},
            'builder-high': {'system': 'high', 'hidden': True, 'permissions': []},
            'unrelated': {'system': 'untouched'}}
        migrated = namespace_harness_agents(agents)
        self.assertTrue(migrated['router']['hidden'])
        self.assertFalse(migrated['harness-router']['hidden'])
        self.assertTrue(migrated['builder-high']['hidden'])
        self.assertTrue(migrated['harness-builder-high']['hidden'])
        self.assertEqual(migrated['harness-router']['permissions'][:2], [
            {'action': 'subagent', 'resource': 'builder', 'effect': 'allow'},
            {'action': 'subagent', 'resource': 'harness-builder', 'effect': 'allow'}])
        again = namespace_harness_agents(migrated)
        self.assertEqual(again, migrated)
        self.assertEqual(again['unrelated'], agents['unrelated'])
    def test_explicit_pool_policy_enables_only_declared_providers(self):
        models={k:'openai/fixture#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')}
        p=profile(models,routing_policy={'version':1,'enabled':True,'roles':{'builder':[{'ref':'anthropic/fixture#high'}]}})
        self.assertEqual(set(p['enabled_providers']),{'openai','anthropic'})
        self.assertEqual(p['experimental']['policies'][0],{'action':'provider.use','resource':'*','effect':'deny'})
        with self.assertRaises(ValueError):
            profile(models,routing_policy={'version':1,'roles':{'builder':[{'ref':'paid/fixture#high'}]}})

    def test_tiers_can_be_openai_anthropic_or_mixed(self):
        tiers = ('FAST','BALANCED','STRONG','MAXIMUM')
        self.assertEqual(profile({k:'anthropic/fixture#medium' for k in tiers})['enabled_providers'], ['anthropic'])
        self.assertEqual(profile({k:('openai/fixture#medium' if k == 'FAST' else 'anthropic/fixture#medium') for k in tiers})['enabled_providers'], ['openai','anthropic'])

    def test_disabled_policy_does_not_activate_candidate_provider(self):
        models={k:'openai/fixture#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')}
        policy={'version':1,'enabled':False,'roles':{'builder':[{'ref':'anthropic/fixture#high'}]}}
        self.assertEqual(profile(models,routing_policy=policy)['enabled_providers'], ['openai'])
        policy['enabled']=True
        policy['roles']['builder'][0]['enabled']=False
        self.assertEqual(profile(models,routing_policy=policy)['enabled_providers'], ['openai'])

    def test_malformed_policy_is_value_error(self):
        models={k:'openai/fixture#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')}
        for policy in (
            None,
            {'version':1,'roles':{'builder':[None]}},
            {'version':1,'roles':{'builder':[{}]}},
            {'version':1,'enabled':'yes','roles':{}},
        ):
            if policy is not None:
                with self.assertRaises(ValueError):
                    profile(models,routing_policy=policy)

    def test_routing_policy_schema_rejects_unknown_keys_and_bad_references(self):
        models={k:'openai/fixture#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')}
        valid={'version':1,'enabled':True,'reservePercent':2,'profiles':{'measured':{}},'roles':{
            'builder':[{'ref':'openai/fixture#medium','profile':'measured','requiresScopedQuota':False}]}}
        self.assertEqual(profile(models,routing_policy=valid)['enabled_providers'], ['openai'])
        for mutate in (
            lambda p:p.update({'unknown':True}),
            lambda p:p.update({'reservePercent':'2'}),
            lambda p:p['roles']['builder'][0].update({'requiresScopedQuota':'false'}),
            lambda p:p['roles']['builder'][0].update({'profile':'missing'}),
            lambda p:p['roles']['builder'][0].update({'unknown':True}),
            lambda p:p.update({'roles':{'harness-imposter':p['roles']['builder']}}),
        ):
            with self.subTest(mutate=mutate):
                policy=copy.deepcopy(valid)
                mutate(policy)
                with self.assertRaises(ValueError):
                    profile(models,routing_policy=policy)
        alias=copy.deepcopy(valid)
        alias['roles']={'harness-verifier':alias['roles']['builder']}
        self.assertEqual(profile(models,routing_policy=alias)['enabled_providers'], ['openai'])

    def test_models_must_be_explicit_subscription_variants(self):
        for invalid in ('other/model#medium','openai/model','openai/model#','anthropic/model#'):
            with self.assertRaises(ValueError):profile({k:invalid for k in ('FAST','BALANCED','STRONG','MAXIMUM')})

    def policy_fixture(self, tmp, policy):
        root=Path(tmp); state=root/'state'; config=state/'config'; config.mkdir(parents=True)
        models=root/'models.json'; models.write_text(json.dumps({k:'openai/fixture#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')}))
        (config/'opencode.json').write_text('{}')
        (config/'routing-policy.json').write_text(policy)
        def run(*extra):
            return subprocess.run([sys.executable,'configure.py','--models',str(models),'--state-dir',str(state),'--replace',*extra],capture_output=True,text=True)
        return config, run

    def test_replace_without_policy_flag_preserves_installed_policy(self):
        policy='{"version": 1, "enabled": true, "roles": {"builder": [{"ref": "anthropic/fixture#high"}]}}'
        with tempfile.TemporaryDirectory() as tmp:
            config,run=self.policy_fixture(tmp,policy)
            for _ in range(2):  # survives repeated deploys
                done=run(); self.assertEqual(done.returncode,0,done.stderr)
                self.assertIn('Routing policy: kept',done.stdout)
                self.assertEqual((config/'routing-policy.json').read_text(),policy)
            self.assertEqual((config/'routing-policy.json').stat().st_mode&0o777,0o600)
            self.assertEqual(list(config.glob('routing-policy.backup-*')),[])
            # The kept policy reaches profile(): its enabled candidate's provider is enabled.
            self.assertEqual(json.loads((config/'opencode.json').read_text())['enabled_providers'],['openai','anthropic'])

    def test_replace_refuses_an_invalid_installed_policy_without_changes(self):
        for policy in ('{"version": 1, "enabled": true}','not json','[]','{"version":1,"roles":{"builder":[{}]}}',
                       '{"version":1,"roles":{"builder":[{"ref":"openai/fixture#high","taskFit":{"testing":{"band":[]}}}]}}','['*100000):
            with self.subTest(policy=policy), tempfile.TemporaryDirectory() as tmp:
                config,run=self.policy_fixture(tmp,policy)
                done=run()
                self.assertEqual(done.returncode,2)
                self.assertIn('--no-routing-policy',done.stderr)
                self.assertNotIn('Traceback',done.stderr)
                self.assertEqual((config/'opencode.json').read_text(),'{}')
                self.assertEqual((config/'routing-policy.json').read_text(),policy)
                self.assertEqual(sorted(p.name for p in config.iterdir()),['opencode.json','routing-policy.json'])

    def test_unexpected_validation_errors_exit_2_without_traceback(self):
        policy='{"version":1,"roles":{}}'
        for error in (KeyError('roles'),TypeError('unhashable'),ValueError('bad'),AttributeError('get')):
            for extra in ([],['--routing-policy']):
                with self.subTest(error=error,extra=extra), tempfile.TemporaryDirectory() as tmp:
                    config,_=self.policy_fixture(tmp,policy)
                    if extra: extra=[*extra,str(config/'routing-policy.json')]
                    argv=['configure.py','--models',str(Path(tmp)/'models.json'),'--state-dir',str(Path(tmp)/'state'),'--replace',*extra]
                    stderr=io.StringIO()
                    with mock.patch.object(sys,'argv',argv), mock.patch.object(configure,'validate_routing_policy',side_effect=error), \
                            contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as stopped:
                        configure.main()
                    self.assertEqual(stopped.exception.code,2)
                    self.assertIn('nothing was changed',stderr.getvalue())
                    if isinstance(error,KeyError): self.assertIn("missing key 'roles'",stderr.getvalue())
                    self.assertEqual(sorted(p.name for p in config.iterdir()),['opencode.json','routing-policy.json'])

    def test_malformed_input_files_exit_2_without_traceback(self):
        with tempfile.TemporaryDirectory() as tmp:
            config,run=self.policy_fixture(tmp,'{"version":1,"roles":{}}')
            bad=Path(tmp)/'bad.json'; bad.write_text('{')
            cases=[('--routing-policy',str(bad)),('--routing-policy',str(Path(tmp)/'missing.json')),('--models',str(bad)),('--models',str(config/'routing-policy.json'))]
            for extra in cases:
                done=run(*extra); self.assertEqual(done.returncode,2,extra); self.assertNotIn('Traceback',done.stderr)
            (config/'configure-choices.json').write_text('{')
            done=run(); self.assertEqual(done.returncode,2); self.assertNotIn('Traceback',done.stderr)
            # Valid JSON with invalid values fails the same way.
            for text in ('{"shell_policy":"bogus"}','[]'):
                with self.subTest(choices=text):
                    (config/'configure-choices.json').write_text(text)
                    done=run(); self.assertEqual(done.returncode,2,done.stderr); self.assertNotIn('Traceback',done.stderr)
                    self.assertIn('configure-choices.json is invalid (',done.stderr)
                    self.assertIn('invalid persisted configure choices',done.stderr); self.assertIn('nothing was changed',done.stderr)
                    self.assertEqual((config/'configure-choices.json').read_text(),text)
            self.assertEqual((config/'opencode.json').read_text(),'{}')

    @staticmethod
    def tree(root):
        return {str(p.relative_to(root)):(p.lstat().st_mode,p.lstat().st_mtime_ns,p.read_bytes() if p.is_file() else None) for p in Path(root).rglob('*')}

    def test_check_validates_and_writes_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            config,run=self.policy_fixture(tmp,'{"version":1,"roles":{}}')
            before=self.tree(tmp); done=run('--check')
            self.assertEqual((done.returncode,done.stdout),(0,'Check passed; nothing was written.\n'),done.stderr)
            self.assertEqual(self.tree(tmp),before)
            fresh=Path(tmp)/'fresh'
            done=subprocess.run([sys.executable,'configure.py','--models',str(Path(tmp)/'models.json'),'--state-dir',str(fresh),'--check'],capture_output=True,text=True)
            self.assertEqual(done.returncode,0,done.stderr); self.assertFalse(fresh.exists())
            # An existing profile still needs --replace.
            done=subprocess.run([sys.executable,'configure.py','--models',str(Path(tmp)/'models.json'),'--state-dir',str(config.parent),'--check'],capture_output=True,text=True)
            self.assertEqual(done.returncode,2); self.assertIn('use --replace',done.stderr)
            self.assertEqual(self.tree(tmp),before)

    def test_check_fails_like_a_real_run(self):
        cases={'models':('models.json','{"FAST":"other/model#medium"}'),'models json':('models.json','{'),'policy':('state/config/routing-policy.json','{"version":1,"enabled":true}'),
               'choices':('state/config/configure-choices.json','{"shell_policy":"bogus"}'),
               'claude auth':('state/config/configure-choices.json','{"claude_auth_plugin":"/nonexistent/claude-auth"}')}
        for name,(path,text) in cases.items():
            with self.subTest(name), tempfile.TemporaryDirectory() as tmp:
                _,run=self.policy_fixture(tmp,'{"version":1,"roles":{}}')
                (Path(tmp)/path).write_text(text); before=self.tree(tmp)
                checked,real=run('--check'),run()
                self.assertEqual((checked.returncode,real.returncode),(2,2))
                self.assertNotIn('Traceback',checked.stderr)
                self.assertEqual(checked.stderr.splitlines()[-1],real.stderr.splitlines()[-1])
                self.assertEqual(self.tree(tmp),before)

    def test_symlinked_policy_is_kept_without_changing_its_target(self):
        policy='{"version":1,"roles":{}}'
        with tempfile.TemporaryDirectory() as tmp:
            config,run=self.policy_fixture(tmp,policy)
            link=config/'routing-policy.json'; target=Path(tmp)/'shared-policy.json'
            link.unlink(); target.write_text(policy); target.chmod(0o644); link.symlink_to(target)
            done=run(); self.assertEqual(done.returncode,0,done.stderr)
            self.assertIn('Routing policy: kept',done.stdout); self.assertIn('is a symlink',done.stdout)
            self.assertTrue(link.is_symlink())
            self.assertEqual((target.read_text(),target.stat().st_mode&0o777),(policy,0o644))
            # Removing (or replacing) the policy affects the link only.
            done=run('--no-routing-policy'); self.assertEqual(done.returncode,0,done.stderr)
            self.assertFalse(link.is_symlink())
            self.assertEqual((target.read_text(),target.stat().st_mode&0o777),(policy,0o644))
            backup,=config.glob('routing-policy.backup-*.json'); self.assertEqual(backup.stat().st_mode&0o777,0o600)
            # A dangling link is an unreadable policy, not a missing one.
            target.unlink(); link.symlink_to(target); before=(config/'opencode.json').read_text()
            done=run(); self.assertEqual(done.returncode,2); self.assertNotIn('Traceback',done.stderr)
            self.assertEqual((config/'opencode.json').read_text(),before)
            done=run('--no-routing-policy'); self.assertEqual(done.returncode,0,done.stderr)
            self.assertFalse(link.is_symlink())

    def test_no_routing_policy_removes_with_private_backup(self):
        policy='{"version": 1, "enabled": true}'
        with tempfile.TemporaryDirectory() as tmp:
            config,run=self.policy_fixture(tmp,policy)
            old=config/'routing-policy.backup-1.json'; old.write_text('{}'); old.chmod(0o644)
            financial=config/'financial-verification.json'; financial.write_text('{"verified_at":"kept"}')
            done=run('--no-routing-policy'); self.assertEqual(done.returncode,0,done.stderr)
            self.assertFalse((config/'routing-policy.json').exists())
            backups=list(config.glob('routing-policy.backup-*.json'))
            self.assertEqual(sorted(p.read_text() for p in backups),sorted(['{}',policy]))
            self.assertEqual({p.stat().st_mode&0o777 for p in backups},{0o600})
            self.assertEqual(financial.read_text(),'{"verified_at":"kept"}')

    def test_new_policy_replaces_installed_one_with_private_backup(self):
        with tempfile.TemporaryDirectory() as tmp:
            config,run=self.policy_fixture(tmp,'{"version":1,"roles":{}}')
            chosen=Path(tmp)/'new.json'; chosen.write_text('{"version":1,"enabled":false,"roles":{}}')
            done=run('--routing-policy',str(chosen)); self.assertEqual(done.returncode,0,done.stderr)
            self.assertEqual(json.loads((config/'routing-policy.json').read_text()),json.loads(chosen.read_text()))
            backup,=config.glob('routing-policy.backup-*.json')
            self.assertEqual((backup.read_text(),backup.stat().st_mode&0o777),('{"version":1,"roles":{}}',0o600))
            self.assertEqual(run('--routing-policy',str(chosen),'--no-routing-policy').returncode,2)

    def test_replace_keeps_newest_ten_profile_backups(self):
        with tempfile.TemporaryDirectory() as tmp:
            config,run=self.policy_fixture(tmp,'{"version":1,"roles":{}}')
            for n in range(1,15): (config/f'opencode.backup-{n}.json').write_text(str(n))
            (config/'opencode.backup-mine.json').write_text('hand made')
            done=run(); self.assertEqual(done.returncode,0,done.stderr)
            numbers=sorted(int(p.name.split('-')[1][:-5]) for p in config.glob('opencode.backup-*.json') if p.name!='opencode.backup-mine.json')
            self.assertEqual(numbers[:9],list(range(6,15)))  # numeric order, not lexical
            self.assertEqual(len(numbers),10)
            self.assertEqual((config/f'opencode.backup-{numbers[-1]}.json').read_text(),'{}')
            self.assertTrue((config/'opencode.backup-mine.json').exists())

    def test_orphaned_policy_is_backed_up_without_existing_profile(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); state=root/'state'; config=state/'config';config.mkdir(parents=True)
            models=root/'models.json';models.write_text(json.dumps({k:'anthropic/fixture#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')}))
            (config/'routing-policy.json').write_text('{"version":1,"enabled":true}')
            subprocess.run([sys.executable,'configure.py','--models',str(models),'--state-dir',str(state)],check=True,capture_output=True)
            self.assertFalse((config/'routing-policy.json').exists())
            self.assertEqual(len(list(config.glob('routing-policy.backup-*.json'))),1)

    def test_anthropic_only_profile_does_not_create_financial_placeholder(self):
        tiers = ('FAST','BALANCED','STRONG','MAXIMUM')
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            models=root/'models.json'; models.write_text(json.dumps({k:'anthropic/fixture#medium' for k in tiers}))
            state=root/'state'
            subprocess.run([sys.executable, 'configure.py', '--models', str(models), '--state-dir', str(state)], check=True)
            self.assertFalse((state/'config'/'financial-verification.json').exists())

    def test_generated_policy_protects_financial_opt_in_in_default_and_explicit_state_directories(self):
        tiers=('FAST','BALANCED','STRONG','MAXIMUM')
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); models=root/'models.json';models.write_text(json.dumps({k:'anthropic/fixture#medium' for k in tiers}))
            default_state=root/'default-state'; alternate_state=root/'alternate-state'
            env={**os.environ,'HARNESS_STATE_DIR':str(default_state)}
            subprocess.run([sys.executable,'configure.py','--models',str(models)],check=True,env=env,capture_output=True)
            subprocess.run([sys.executable,'configure.py','--models',str(models),'--state-dir',str(alternate_state)],check=True,capture_output=True)
            protected={'action':'edit','resource':'*anthropic-financial-policy.json','effect':'deny'}
            for state in (default_state,alternate_state):
                generated=json.loads((state/'config'/'opencode.json').read_text())
                self.assertIn(protected,generated['permissions'])
                self.assertIn(protected,generated['agents']['harness-builder']['permissions'])

    def test_shell_policy_allowlist_default_and_permissive_option(self):
        models={k:'anthropic/fixture#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')}
        default=profile(models)
        shell=[r for r in default['permissions'] if r['action']=='shell']
        self.assertEqual(shell,[{'action':'shell','resource':c,'effect':'allow'} for c in ALLOWLIST_SHELL_ALLOW])
        self.assertNotIn({'action':'shell','resource':'*','effect':'allow'},default['permissions'])
        self.assertEqual(default['permissions'][0],{'action':'*','resource':'*','effect':'ask'})
        permissive=profile(models,shell_policy='permissive')
        shell=[r for r in permissive['permissions'] if r['action']=='shell']
        self.assertEqual(shell[0],{'action':'shell','resource':'*','effect':'allow'})
        asks=[r['resource'] for r in shell[1:] if r['effect']=='ask']
        self.assertEqual(sorted(asks),sorted(SECRET_SHELL_ASK+SECRET_REASSERT_SHELL_ASK))  # 0.4.0: dangerous asks -> allow
        self.assertTrue(all(r['effect']=='ask' or r['resource'] in ENV_TEMPLATE_SHELL_ALLOW+SECRET_CODE_SHELL_ALLOW+DANGEROUS_COMMAND_ASK+WRAPPED_COMMAND_ASK for r in shell[1:]))
        for required in ('git push *--force*','git push * +*','sudo *','rm -rf *','*.env*','bash -*','eval *','git commit*'):
            self.assertIn(required,DANGEROUS_SHELL_ASK)
        # Read-only roles keep their agent-level shell deny, which follows the global allow.
        for role in ('harness-router','harness-scout','harness-reviewer'):
            self.assertIn({'action':'shell','resource':'*','effect':'deny'},permissive['agents'][role]['permissions'])
        for generated in (default,permissive):
            for role in ('harness-builder','harness-quick-builder','builder'):
                self.assertTrue(generated['agents'][role]['system'].endswith(BUILDER_FILE_WRITE_GUIDANCE))
            self.assertNotIn(BUILDER_FILE_WRITE_GUIDANCE,generated['agents']['harness-verifier']['system'])
        with self.assertRaises(ValueError):
            profile(models,shell_policy='yolo')

    def test_tmp_scratch_is_opt_in_persisted_and_narrow(self):
        tiers=('FAST','BALANCED','STRONG','MAXIMUM')
        rule={'action':'external_directory','resource':'/tmp/*','effect':'allow'}
        models={k:'anthropic/fixture#medium' for k in tiers}
        base,scratch=profile(models,shell_policy='permissive'),profile(models,shell_policy='permissive',tmp_scratch=True)
        self.assertNotIn(rule,base['permissions'])
        self.assertIn(rule,scratch['permissions'])
        # Nothing else changes, and no agent overrides external_directory.
        self.assertEqual([r for r in scratch['permissions'] if r!=rule],base['permissions'])
        self.assertEqual(scratch['agents'],base['agents'])
        self.assertFalse(any(r['action']=='external_directory' for a in scratch['agents'].values() for r in a.get('permissions',[])))
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); mfile=root/'models.json'; mfile.write_text(json.dumps(models))
            state=root/'state'; config=state/'config'
            run=lambda *extra: subprocess.run([sys.executable,'configure.py','--models',str(mfile),'--state-dir',str(state),*extra],check=True,capture_output=True,text=True)
            out=run('--allow-tmp-scratch')
            self.assertIn('/tmp scratch (external_directory /tmp/*): allowed',out.stdout)
            self.assertIn(rule,json.loads((config/'opencode.json').read_text())['permissions'])
            run('--replace')  # persisted
            self.assertIn(rule,json.loads((config/'opencode.json').read_text())['permissions'])
            run('--replace','--no-allow-tmp-scratch')
            self.assertNotIn(rule,json.loads((config/'opencode.json').read_text())['permissions'])
            self.assertFalse(json.loads((config/'configure-choices.json').read_text())['tmp_scratch'])

    def test_check_receipts_external_directory_is_always_allowed_narrow_and_absolute(self):
        tiers=('FAST','BALANCED','STRONG','MAXIMUM')
        models={k:'anthropic/fixture#medium' for k in tiers}
        ext=lambda p: [r for r in p['permissions'] if r['action']=='external_directory']
        with tempfile.TemporaryDirectory(dir='.') as tmp:
            rel=Path(os.path.relpath(tmp))/'state'; self.assertFalse(rel.is_absolute())
            resolved=rel.resolve()
            rule={'action':'external_directory','resource':f'{resolved}/check-receipts/*','effect':'allow'}
            for scratch in (False,True):
                p=profile(models,tmp_scratch=scratch,state_dir=rel)
                self.assertEqual([r for r in ext(p) if r['resource']!='/tmp/*'],[rule])
                self.assertEqual(any(r['resource']=='/tmp/*' for r in ext(p)),scratch)
                self.assertTrue(Path(rule['resource'][:-2]).is_absolute())
                for bad in (str(resolved),f'{resolved}/*',f'{resolved}/config/*',f'{resolved}/config'):
                    self.assertFalse(any(r['resource']==bad for r in ext(p)))
                for action in ('read','edit'):
                    for secret in ('*.env','*auth.json'):
                        self.assertIn({'action':action,'resource':secret,'effect':'deny'},p['permissions'])
                self.assertFalse(any(r['action']=='external_directory' for a in p['agents'].values() for r in a.get('permissions',[])))
            home=profile(models,state_dir=Path('~/st'))
            self.assertIn({'action':'external_directory','resource':f'{Path.home().resolve()}/st/check-receipts/*','effect':'allow'},home['permissions'])
            # Default (no state_dir) follows HARNESS_STATE_DIR like --state-dir does.
            old=os.environ.get('HARNESS_STATE_DIR'); os.environ['HARNESS_STATE_DIR']=str(rel)
            try: self.assertIn(rule,profile(models)['permissions'])
            finally:
                if old is None: del os.environ['HARNESS_STATE_DIR']
                else: os.environ['HARNESS_STATE_DIR']=old
            mfile=Path(tmp)/'models.json'; mfile.write_text(json.dumps(models)); config=resolved/'config'
            run=lambda *extra: subprocess.run([sys.executable,'configure.py','--models',str(mfile),'--state-dir',str(rel),*extra],check=True,capture_output=True,text=True)
            out=run()
            self.assertIn(f'Check receipts (external_directory {resolved}/check-receipts/*): allowed.',out.stdout)
            self.assertIn(rule,json.loads((config/'opencode.json').read_text())['permissions'])
            self.assertEqual(json.loads((config/'configure-choices.json').read_text()),{'shell_policy':'allowlist','tmp_scratch':False})
            run('--replace','--allow-tmp-scratch')
            generated=json.loads((config/'opencode.json').read_text())
            self.assertEqual([r for r in ext(generated) if r['resource']!='/tmp/*'],[rule])
            self.assertEqual(set(json.loads((config/'configure-choices.json').read_text())),{'shell_policy','tmp_scratch'})

    def test_readonly_roles_get_repo_identity_instead_of_shell(self):
        p=profile({k:'anthropic/fixture#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')})
        self.assertIn({'action':'repo_identity','resource':'*','effect':'allow'},p['permissions'])
        router=p['agents']['harness-router']
        self.assertIn({'action':'shell','resource':'*','effect':'deny'},router['permissions'])
        self.assertIn('repo_identity',router['system'])
        self.assertNotIn('repo_identity',p['agents']['harness-builder']['system'])

    def test_full_auto_projects_are_persisted_validated_and_leave_the_profile_alone(self):
        tiers=('FAST','BALANCED','STRONG','MAXIMUM')
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp).resolve(); models=root/'models.json'; models.write_text(json.dumps({k:'anthropic/fixture#medium' for k in tiers}))
            state=root/'state'; config=state/'config'; project=root/'wnc'; project.mkdir(); other=root/'other'; other.mkdir()
            run=lambda *extra,check=True: subprocess.run([sys.executable,'configure.py','--models',str(models),'--state-dir',str(state),*extra],check=check,capture_output=True,text=True)
            run('--shell-policy','permissive')
            before=(config/'opencode.json').read_text()
            out=run('--replace','--full-auto-project',str(project/'.'))
            self.assertIn(f'Full-auto projects: {project}.',out.stdout)
            choices=json.loads((config/'configure-choices.json').read_text())
            self.assertEqual(choices['full_auto_projects'],[{'directory':str(project),'data_dirs':[]}])
            self.assertEqual(choices['shell_policy'],'permissive')
            # Runtime-only: the generated profile does not change.
            self.assertEqual((config/'opencode.json').read_text(),before)
            run('--replace','--full-auto-project',str(project),'--full-auto-project',str(other))  # idempotent per directory
            self.assertEqual([e['directory'] for e in json.loads((config/'configure-choices.json').read_text())['full_auto_projects']],[str(project),str(other)])
            run('--replace')  # persisted
            self.assertEqual(len(json.loads((config/'configure-choices.json').read_text())['full_auto_projects']),2)
            run('--replace','--no-full-auto-project',str(other))
            self.assertEqual(json.loads((config/'configure-choices.json').read_text())['full_auto_projects'],[{'directory':str(project),'data_dirs':[]}])
            for bad in ('/', str(root/'missing')):
                self.assertNotEqual(run('--replace','--full-auto-project',bad,check=False).returncode,0)
            (config/'configure-choices.json').write_text(json.dumps({'shell_policy':'permissive','full_auto_projects':[{'directory':'relative'}]}))
            self.assertIn('invalid persisted configure choices',run('--replace',check=False).stderr)

    def test_push_flags_are_persisted_validated_and_removable(self):
        tiers=('FAST','BALANCED','STRONG','MAXIMUM')
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp).resolve(); models=root/'models.json'; models.write_text(json.dumps({k:'anthropic/fixture#medium' for k in tiers}))
            state=root/'state'; choices=state/'config/configure-choices.json'; a=root/'a'; b=root/'b'; a.mkdir(); b.mkdir()
            run=lambda *extra: subprocess.run([sys.executable,'configure.py','--models',str(models),'--state-dir',str(state),*extra],capture_output=True,text=True)
            saved=lambda: {Path(e['directory']).name:{k:v for k,v in e.items() if k.startswith('no_')} for e in json.loads(choices.read_text())['full_auto_projects']}
            out=run('--full-auto-project',str(a),'--full-auto-project',str(b),'--full-auto-no-deploy',str(a),'--full-auto-no-push-main',str(b))
            self.assertEqual(out.returncode,0,out.stderr)
            self.assertIn(f'Push/deploy restrictions: {a}: no_push_deploy.',out.stdout)
            self.assertIn(f'Push/deploy restrictions: {b}: no_push_main_or_deploy.',out.stdout)
            expected={'a':{'no_push_deploy':True},'b':{'no_push_main_or_deploy':True}}
            self.assertEqual(saved(),expected)
            self.assertEqual(run('--replace','--full-auto-project',str(a)).returncode,0)  # kept
            self.assertEqual(saved(),expected)
            run('--replace','--full-auto-allow-deploy',str(a),'--full-auto-no-push-main',str(a),'--full-auto-allow-deploy',str(b))
            self.assertEqual(saved(),{'a':{'no_push_main_or_deploy':True},'b':{}})
            self.assertIn('not a full-auto project',run('--replace','--full-auto-no-push-main',str(root/'c')).stderr)
            for flag in ('no_push_deploy','no_push_main_or_deploy'):
                choices.write_text(json.dumps({'full_auto_projects':[{'directory':str(a),flag:'yes'}]}))
                self.assertIn('invalid persisted configure choices',run('--replace').stderr)

    def test_router_tier_choice_escalation_role_and_persistence(self):
        import configure
        models={k:f'anthropic/{k.lower()}#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')}
        usual,strong=(profile(models,router_tier=tier)['agents'] for tier in ('BALANCED','STRONG'))
        self.assertEqual(profile(models)['agents'],usual)
        self.assertEqual(usual['harness-router']['model'],'anthropic/balanced#medium')
        self.assertEqual(strong['harness-router']['model'],'anthropic/strong#medium')
        for agents in (usual,strong):
            high=agents['harness-router-high']
            self.assertEqual((high['model'],high['mode'],high.get('hidden',False)),('anthropic/strong#medium','primary',False))
            self.assertTrue(agents['router-high']['hidden'])
            # Same role: only the model, description and escalation advice differ.
            self.assertEqual(high['permissions'],agents['harness-router']['permissions'])
            self.assertIn({'action':'shell','resource':'*','effect':'deny'},high['permissions'])
            self.assertNotIn(configure.ROUTER_ESCALATION_GUIDANCE,high['system'])
            # A router is a root: no role may dispatch one.
            for agent in agents.values():
                for rule in agent['permissions']:
                    if rule['action']=='subagent' and rule['effect']=='allow': self.assertNotIn('router',rule['resource'])
            # Nothing else moves with the router tier.
            self.assertEqual(agents['harness-coordinator']['model'],'anthropic/balanced#medium')
            self.assertEqual(agents['harness-reviewer']['model'],'anthropic/strong#medium')
        self.assertIn('harness-router-high',usual['harness-router']['system'])
        self.assertEqual(strong['harness-router']['system'],strong['harness-router-high']['system'])
        for bad in ('FAST','MAXIMUM','opus',None):
            with self.assertRaises(ValueError): profile(models,router_tier=bad)
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); path=root/'models.json'; path.write_text(json.dumps(models)); config=root/'state/config'
            run=lambda *extra: subprocess.run([sys.executable,'configure.py','--models',str(path),'--state-dir',str(root/'state'),*extra],capture_output=True,text=True)
            router=lambda: json.loads((config/'opencode.json').read_text())['agents']['harness-router']['model']
            self.assertIn('Router tier: BALANCED (anthropic/balanced#medium)',run().stdout)
            self.assertNotIn('router_tier',json.loads((config/'configure-choices.json').read_text()))
            self.assertEqual(run('--replace','--router-tier','STRONG').returncode,0)
            self.assertEqual(router(),'anthropic/strong#medium')
            run('--replace')  # a deploy passes no tier: the choice stays
            self.assertEqual(router(),'anthropic/strong#medium')
            run('--replace','--router-tier','BALANCED')
            self.assertEqual(router(),'anthropic/balanced#medium')
            self.assertNotEqual(run('--replace','--router-tier','FAST').returncode,0)
            (config/'configure-choices.json').write_text(json.dumps({'router_tier':'MAXIMUM'}))
            self.assertIn('invalid persisted configure choices',run('--replace').stderr)

    def test_shell_policy_choice_is_persisted_across_replace(self):
        tiers=('FAST','BALANCED','STRONG','MAXIMUM')
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); models=root/'models.json'; models.write_text(json.dumps({k:'anthropic/fixture#medium' for k in tiers}))
            state=root/'state'; config=state/'config'
            run=lambda *extra: subprocess.run([sys.executable,'configure.py','--models',str(models),'--state-dir',str(state),*extra],check=True,capture_output=True,text=True)
            run()
            self.assertEqual(json.loads((config/'configure-choices.json').read_text()),{'shell_policy':'allowlist','tmp_scratch':False})
            out=run('--replace','--shell-policy','permissive')
            self.assertIn('Shell policy: permissive',out.stdout)
            generated=json.loads((config/'opencode.json').read_text())
            self.assertIn({'action':'shell','resource':'*','effect':'allow'},generated['permissions'])
            run('--replace')  # no flag: keeps the persisted permissive choice
            generated=json.loads((config/'opencode.json').read_text())
            self.assertIn({'action':'shell','resource':'*','effect':'allow'},generated['permissions'])
            run('--replace','--shell-policy','allowlist')
            generated=json.loads((config/'opencode.json').read_text())
            self.assertNotIn({'action':'shell','resource':'*','effect':'allow'},generated['permissions'])
            self.assertEqual(oct((config/'opencode.json').stat().st_mode & 0o777),'0o600')
            self.assertEqual([p.name for p in config.iterdir() if p.name.endswith('.tmp')],[])
            (config/'configure-choices.json').write_text('{"shell_policy":"bogus"}')
            bad=subprocess.run([sys.executable,'configure.py','--models',str(models),'--state-dir',str(state),'--replace'],capture_output=True,text=True)
            self.assertNotEqual(bad.returncode,0)

    def test_compaction_token_threshold_is_optional_validated_and_persisted(self):
        tiers=('FAST','BALANCED','STRONG','MAXIMUM')
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); models=root/'models.json'; models.write_text(json.dumps({k:'anthropic/fixture#medium' for k in tiers}))
            state=root/'state'; config=state/'config'
            cmd=lambda *extra: [sys.executable,'configure.py','--models',str(models),'--state-dir',str(state),*extra]
            out=subprocess.run(cmd(),check=True,capture_output=True,text=True)
            self.assertIn('Compaction token threshold: 120000',out.stdout)
            self.assertNotIn('compaction_tokens',json.loads((config/'configure-choices.json').read_text()))
            out=subprocess.run(cmd('--replace','--compaction-tokens','90000'),check=True,capture_output=True,text=True)
            self.assertIn('Compaction token threshold: 90000',out.stdout)
            self.assertEqual(json.loads((config/'configure-choices.json').read_text())['compaction_tokens'],90000)
            subprocess.run(cmd('--replace'),check=True,capture_output=True,text=True)  # no flag keeps the persisted value
            self.assertEqual(json.loads((config/'configure-choices.json').read_text())['compaction_tokens'],90000)
            for bad in ('0','999','abc','10000001'):
                result=subprocess.run(cmd('--replace','--compaction-tokens',bad),capture_output=True,text=True)
                self.assertNotEqual(result.returncode,0,bad)
            self.assertEqual(json.loads((config/'configure-choices.json').read_text())['compaction_tokens'],90000)
            (config/'configure-choices.json').write_text('{"shell_policy":"allowlist","compaction_tokens":true}')
            self.assertNotEqual(subprocess.run(cmd('--replace'),capture_output=True,text=True).returncode,0)

    @staticmethod
    def fake_claude_auth(directory, name='opencode-claude-auth', version='3.0.0'):
        directory=Path(directory); (directory/'dist').mkdir(parents=True)
        (directory/'package.json').write_text(json.dumps({'name':name,'version':version}))
        (directory/'index.mjs').write_text('export * from "./dist/index.js"\n')
        (directory/'dist'/'index.js').write_text('export default {}\n')
        return directory

    def test_claude_auth_plugin_entry_only_for_anthropic_and_verified_build(self):
        from configure import verified_claude_auth_plugin, find_claude_auth_plugin
        tiers=('FAST','BALANCED','STRONG','MAXIMUM')
        with tempfile.TemporaryDirectory() as tmp:
            release=Path(tmp)/'prefix'/'releases'/'0.2.0'
            plugin=self.fake_claude_auth(release/'plugins'/'v2'/'claude-auth')
            self.assertEqual(find_claude_auth_plugin(release),plugin.resolve())
            claude=profile({k:'anthropic/fixture#medium' for k in tiers},claude_auth_plugin=plugin)
            self.assertEqual(claude['plugins'][-1],plugin.resolve().as_uri())
            self.assertEqual(len(claude['plugins']),5)
            openai=profile({k:'openai/fixture#medium' for k in tiers},claude_auth_plugin=plugin)
            self.assertNotIn(plugin.resolve().as_uri(),openai['plugins'])
            self.assertEqual(len(profile({k:'anthropic/fixture#medium' for k in tiers})['plugins']),4)
            # <prefix>/vendor/claude-auth is detected when the release has none.
            other=Path(tmp)/'p2'/'releases'/'0.3.0'; other.mkdir(parents=True)
            vendor=self.fake_claude_auth(Path(tmp)/'p2'/'vendor'/'claude-auth')
            self.assertEqual(find_claude_auth_plugin(other),vendor.resolve())
            for bad in (self.fake_claude_auth(Path(tmp)/'wrongname',name='other'),
                        self.fake_claude_auth(Path(tmp)/'wrongversion',version='3.0.1'),Path(tmp)/'missing'):
                self.assertIsNone(verified_claude_auth_plugin(bad))
            unbuilt=self.fake_claude_auth(Path(tmp)/'unbuilt'); (unbuilt/'dist'/'index.js').unlink()
            self.assertIsNone(verified_claude_auth_plugin(unbuilt))

    def test_configure_cli_generates_persists_and_carries_forward_claude_auth(self):
        tiers=('FAST','BALANCED','STRONG','MAXIMUM')
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); models=root/'models.json'; models.write_text(json.dumps({k:'anthropic/fixture#medium' for k in tiers}))
            state=root/'state'; config=state/'config'
            plugin=self.fake_claude_auth(root/'vendor'/'claude-auth')
            run=lambda *extra: subprocess.run([sys.executable,'configure.py','--models',str(models),'--state-dir',str(state),*extra],capture_output=True,text=True)
            out=run()
            self.assertEqual(out.returncode,0,out.stderr); self.assertIn('WARNING',out.stdout)
            self.assertFalse(any(u.endswith('/claude-auth') for u in json.loads((config/'opencode.json').read_text())['plugins']))
            out=run('--replace','--claude-auth-plugin',str(plugin),'--shell-policy','permissive')
            self.assertEqual(out.returncode,0,out.stderr)
            self.assertIn(plugin.resolve().as_uri(),json.loads((config/'opencode.json').read_text())['plugins'])
            self.assertEqual(json.loads((config/'configure-choices.json').read_text())['claude_auth_plugin'],str(plugin.resolve()))
            out=run('--replace')  # persisted choice keeps the entry
            self.assertIn(plugin.resolve().as_uri(),json.loads((config/'opencode.json').read_text())['plugins'])
            # Without a persisted choice, a still-valid entry in the replaced profile is carried forward.
            (config/'configure-choices.json').write_text('{"shell_policy":"permissive"}')
            out=run('--replace')
            self.assertIn(plugin.resolve().as_uri(),json.loads((config/'opencode.json').read_text())['plugins'])
            self.assertNotIn('WARNING',out.stdout)
            bad=run('--replace','--claude-auth-plugin',str(root/'nope'))
            self.assertNotEqual(bad.returncode,0)
            (config/'configure-choices.json').write_text(json.dumps({'shell_policy':'permissive','claude_auth_plugin':str(root/'nope')}))
            self.assertNotEqual(run('--replace').returncode,0)

    def test_profile_write_is_atomic_rename(self):
        with tempfile.TemporaryDirectory() as tmp:
            target=Path(tmp)/'opencode.json'; target.write_text('{"old":true}')
            inode=target.stat().st_ino
            atomic_write_text(target,'{"new":true}\n')
            self.assertEqual(target.read_text(),'{"new":true}\n')
            # Replaced by rename (new inode), never truncated in place.
            self.assertNotEqual(target.stat().st_ino,inode)
            self.assertEqual(oct(target.stat().st_mode & 0o777),'0o600')
            self.assertEqual(sorted(p.name for p in Path(tmp).iterdir()),['opencode.json'])

    def test_generating_twice_gives_byte_identical_prompts(self):
        # Agent system prompts are the cached prefix of every request: they must
        # not depend on time, run order or the state directory.
        tiers=('FAST','BALANCED','STRONG','MAXIMUM')
        models_value={'FAST':'anthropic/claude-haiku-5-5#low','BALANCED':'anthropic/claude-sonnet-5-6#medium','STRONG':'anthropic/claude-opus-5-6#high','MAXIMUM':'anthropic/claude-fable-5-2#high'}
        first=json.dumps(profile(models_value),sort_keys=False)
        second=json.dumps(profile(copy.deepcopy(models_value)),sort_keys=False)
        self.assertEqual(first,second)
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); models=root/'models.json'; models.write_text(json.dumps(models_value))
            outputs=[]
            for state, extra in ((root/'a',[]),(root/'a',['--replace']),(root/'b',[])):
                subprocess.run([sys.executable,'configure.py','--models',str(models),'--state-dir',str(state),*extra],check=True,capture_output=True)
                outputs.append((state/'config'/'opencode.json').read_bytes())
            self.assertEqual(outputs[0],outputs[1])
            prompts=[{name:agent.get('system') for name,agent in json.loads(raw)['agents'].items()} for raw in outputs]
            self.assertEqual(prompts[0],prompts[2])
            harness=[name for name in prompts[0] if name.startswith('harness-')]
            self.assertIn('harness-router',harness)
            for name in harness:
                text=prompts[0][name]
                self.assertIsInstance(text,str,name)
                self.assertNotIn(tmp,text,name)
                self.assertIsNone(re.search(r'\b20\d\d-\d\d-\d\d(?:T|\b)|\b1[67]\d{11}\b',text),name)

    def test_permissive_asks_for_dangerous_commands_behind_wrappers(self):
        import fnmatch
        p=profile({k:'openai/fixture#medium' for k in ('FAST','BALANCED','STRONG','MAXIMUM')},shell_policy='permissive')
        rules=[r for r in p['permissions'] if r['action']=='shell']
        def effect(command):
            out=None
            for rule in rules:
                if fnmatch.fnmatchcase(command,rule['resource']): out=rule['effect']
            return out
        for command in ('python3 check_receipt.py -- git push -f origin main','env X=1 git commit -m x','xargs git push --force','git push -f','git push origin +main','git push --delete origin x','git reset --hard','git rebase main','timeout 5 kill 1',
                        'nohup git reset --hard','env X=1 sh -c y','xargs rm -rf','find . -name x -exec rm -rf {} +','git commit -m x','sudo ls','timeout 5 git add x','git add -A','git branch -d x','git commit --amend'):
            self.assertEqual(effect(command),'allow',command)  # 0.4.0: the shell guard hard-denies the dangerous forms
        for command in ('git log --oneline -5','git status','git diff --stat','python3 check_receipt.py run -- pytest -q','pytest -q tests',
                        'npm run lint','ruff check .','timeout 60 pytest -q','timeout 5 git status','env X=1 ssh host','xargs grep foo',
                        'git push','git push -u origin feature-fix','git push origin main','python3 check_receipt.py -- git push origin main'):
            self.assertEqual(effect(command),'allow',command)

if __name__=='__main__':unittest.main()
