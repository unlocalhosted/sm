// Stores hold the flag a component shows. The store itself never tests it, so its name is what says it is a wait.
import { makeObservable, observable, runInAction } from 'mobx';
import { create } from 'zustand';
import { Component } from 'react';

// stuck-wait: yes (a MobX store; the request fails and `loader` stays on)
export class WorkspaceStore {
  loader = false;
  workspaces: Record<string, unknown> = {};
  constructor(private workspaceService: { userWorkspaces(): Promise<{ id: string }[]> }) { makeObservable(this, { loader: observable }); }
  fetchWorkspaces = async () => {
    this.loader = true;
    const list = await this.workspaceService.userWorkspaces();
    runInAction(() => { for (const w of list) this.workspaces[w.id] = w; });
    this.loader = false;
    return list;
  };
}
// stuck-wait: yes (the set and the release sit in runInAction)
export class MemberStore {
  isLoading = false;
  members: unknown[] = [];
  constructor(private api: { members(): Promise<unknown[]> }) {}
  async load() {
    runInAction(() => { this.isLoading = true; });
    const members = await this.api.members();
    runInAction(() => { this.members = members; this.isLoading = false; });
  }
}
// stuck-wait: no (finally)
export class CycleStore {
  loader = false;
  constructor(private cycleService: { list(): Promise<unknown[]> }) {}
  fetch = async () => {
    this.loader = true;
    try { return await this.cycleService.list(); } finally { runInAction(() => { this.loader = false; }); }
  };
}
// stuck-wait: no (put back in both branches)
export class ModuleStore {
  fetching = false;
  error: unknown = null;
  constructor(private moduleService: { list(): Promise<unknown[]> }) {}
  fetch = async () => {
    this.fetching = true;
    try { const list = await this.moduleService.list(); this.fetching = false; return list; }
    catch (e) { this.error = e; this.fetching = false; throw e; }
  };
}
// stuck-wait: no (private: nobody outside can show it, and the class never tests it)
export class TagStore {
  private saving = false;
  constructor(private tagService: { save(): Promise<void> }) {}
  save = async () => { this.saving = true; await this.tagService.save(); this.saving = false; };
}
// stuck-wait: no (not a wait by name, and nothing here tests it)
export class LabelStore {
  dirty = false;
  constructor(private labelService: { save(): Promise<void> }) {}
  save = async () => { this.dirty = true; await this.labelService.save(); this.dirty = false; };
}

// stuck-wait: yes (Zustand)
export const useProjects = create<{ loading: boolean; projects: unknown[]; load(): Promise<void> }>()((set) => ({
  loading: false,
  projects: [],
  load: async () => {
    set({ loading: true });
    const projects = await fetchProjects();
    set({ projects, loading: false });
  },
}));
// stuck-wait: no (Zustand, catch puts it back)
export const useTeams = create<{ loading: boolean; teams: unknown[]; load(): Promise<void> }>()((set) => ({
  loading: false,
  teams: [],
  load: async () => {
    set({ loading: true });
    try { const teams = await fetchTeams(); set({ teams, loading: false }); }
    catch { set({ loading: false }); }
  },
}));

// stuck-wait: yes (a React class's state)
export class Invite extends Component<{ email: string }, { submitting: boolean }> {
  state = { submitting: false };
  onSubmit = async () => {
    this.setState({ submitting: true });
    await Client.sendInvite(this.props.email);
    this.setState({ submitting: false });
  };
  render() { return null; }
}
// stuck-wait: no (a class component's props are a store's bound actions: they answer with the failure)
export class Invite3 extends Component<{ actions: { send(): Promise<{ error?: unknown }> }; savePreferences(): Promise<{ error?: unknown }>; load(): Promise<{ error?: unknown }> }, { submitting: boolean }> {
  state = { submitting: false };
  onSubmit = async () => {
    const { load } = this.props;
    this.setState({ submitting: true });
    await this.props.actions.send();
    await this.props.savePreferences();
    await load();
    this.setState({ submitting: false });
  };
  render() { return null; }
}
// stuck-wait: no (the method called before the return puts it back)
export class Terms extends Component<{ text: string }, { saving: boolean }> {
  state = { saving: false };
  fail = () => { this.setState({ saving: false }); };
  submit = async () => {
    this.setState({ saving: true });
    const result = await Client.createTerms(this.props.text);
    if (result.error) { this.fail(); return; }
    this.setState({ saving: false });
  };
  render() { return null; }
}
// stuck-wait: no (finally)
export class Invite2 extends Component<{ send(): Promise<void> }, { submitting: boolean }> {
  state = { submitting: false };
  onSubmit = async () => {
    this.setState({ submitting: true });
    try { await this.props.send(); } finally { this.setState({ submitting: false }); }
  };
  render() { return null; }
}
declare const Client: { sendInvite(email: string): Promise<void>; createTerms(text: string): Promise<{ error?: unknown }> };
declare function fetchProjects(): Promise<unknown[]>;
declare function fetchTeams(): Promise<unknown[]>;
