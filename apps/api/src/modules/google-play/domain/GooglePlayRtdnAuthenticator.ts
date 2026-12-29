export interface GooglePlayRtdnAuthenticator {
  verify(authorizationHeader: string | undefined): Promise<void>;
}
