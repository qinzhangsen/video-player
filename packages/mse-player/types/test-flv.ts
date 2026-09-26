import msePlayer from '../';

type LoaderStatusAlias = msePlayer.LoaderStatus;
type LoaderErrorsAlias = msePlayer.LoaderErrors;

interface MediaDataSourceExt extends msePlayer.MediaDataSource {
    example: string;
}
