import { api } from './api';

// the busy field is put back by whichever answer lands first, and the method runs again when props change
export class List {
  props: { options: object } = { options: {} };
  isFetching = false;
  offset = 0;
  componentDidUpdate() { this.fetchResults(); }
  fetchResults = async () => {
    this.isFetching = true;
    try {
      const results = await api.fetch({ offset: this.offset, ...this.props.options });
      this.offset += results.length;
    } finally { this.isFetching = false; }
  };
}

// the answer is kept in a field, asked with the method's own argument
export class Issues {
  issues: string[] = [];
  fetchIssues = async (projectId: string) => {
    const response = await api.getIssues(projectId);
    this.issues = response.items;
  };
}

// fixed: only the latest run writes
export class ListCounted {
  props: { options: object } = { options: {} };
  isFetching = false;
  fetchCounter = 0;
  componentDidUpdate() { this.fetchResults(); }
  fetchResults = async () => {
    this.isFetching = true;
    const counter = ++this.fetchCounter;
    try { await api.fetch({ ...this.props.options }); } finally { if (counter >= this.fetchCounter) this.isFetching = false; }
  };
}

// fixed: the earlier request is aborted
export class IssuesAbort {
  issues: string[] = [];
  controller = new AbortController();
  fetchIssues = async (projectId: string) => {
    this.controller.abort();
    this.controller = new AbortController();
    const response = await api.getIssues(projectId, { signal: this.controller.signal });
    this.issues = response.items;
  };
}

// the answer handed to the class's own method, which keeps it
export class Board {
  rows: string[] = [];
  onFetched(response: { items: string[] }) { this.rows = response.items; }
  fetchRows = async (projectId: string) => {
    const response = await api.getIssues(projectId);
    this.onFetched(response);
  };
}

// each answer kept under what it was asked with: none replaces another
export class Details {
  details: Record<string, object> = {};
  fetchDetails = async (issueId: string) => {
    const response = await api.getIssue(issueId);
    this.details = { ...this.details, [issueId]: response };
  };
}

// a switch with a default asks for the same thing either way
export class Settings {
  data: object | undefined = undefined;
  fetchSettings = async (bustCache: boolean = false) => {
    const settings = await api.currentUserSettings(bustCache);
    this.data = settings;
  };
}
