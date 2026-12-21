
export const ComposeProvider = ({ providers, children }: { providers: React.ComponentType<{ children: React.ReactNode }>[]; children: React.ReactNode }) =>
    providers.reduceRight((acc, Provider) => <Provider>{acc}</Provider>, children)
